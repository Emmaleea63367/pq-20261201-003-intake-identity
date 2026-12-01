# 备用出库调度安全

这是一个离线演练工具。调度员创建合成出库工单，独立组织核准，值班人员把工单预约到已取证的终端。终端用独立的本地状态生成合成凭单和签名回执。项目不连接业务网络、传感器或实际出库设备。

## 运行

使用 Node.js 22.23.4。项目依赖 Node 内置的 SQLite 和加密模块。

- `npm start` 列出命令。公开入口也可通过 `node app/cli.js` 调用。
- `npm test` 检查状态迁移、授权、并发、独立取证和丢回执后的恢复。
- `npm run build` 检查 JavaScript 语法和运行入口。
- `npm run acceptance` 使用临时调度库和两个独立终端演练主终端隔离、未用证明核准和备用终端接手。

命令通过 `--input` 读取 JSON，结果输出为 JSON。用 `--output` 时必须指定一个尚不存在的文件。调度台和各终端使用各自的私有工作目录。初始化会为每处生成本地签名材料。经办身份假定由持有私有工作目录的本地运行者指定，各操作另外检查经办角色、库区和需要独立复核的组织关系。

## 办理和核查

1. 使用 `init-desk` 建调度台，用 `desk add-operator` 分配经办职责。安全管理员通过 `desk install-profile` 登记配置，终端分别通过 `init-terminal` 初始化。
2. 将终端公钥、所属库区、配置及容量登记在调度台。终端用 `observe-terminal` 生成带签名观测，调度台用 `desk observe-station` 或 `desk import-observations` 接收。取证不合格或终端隔离时无法获得新的执行许可。
3. 开单人使用 `desk open-order`，独立组织通过 `desk confirm-order` 复核。调度员依据 `desk allocate` 预约和签发，再通过 `run-terminal` 办理。终端为每次许可保留已经实际产生的结果，可在回执丢失后取回。
4. 将回执交给 `desk record-receipt`，独立人员使用 `desk reconcile-receipt` 确认实际已办或确实未用。预约一旦下发，即使许可到期或终端被隔离，也要在回执查清之前保留占用。
5. 可独立校验终端凭单、完结证明和签名审计分段。分段核查应从已知起点和此前摘要接续。审定中的预约还可用 `desk explain-reconciliation` 查询许可、观测、回执和复核状态。

`core/` 管理 SQLite、经办身份和签名契约。`terminal/` 管理配置、终端观测及模拟设备。`dispatch/` 负责工单、预约、许可及回执。`assurance/` 处理隔离、独立审验和证据追溯。`app/` 提供入口和业务演练。

## 跨渠道关联与更正

调度室可能同时接到值班系统和纸单转录的请求：两份记录各有编号和原经办人，却对应同一项已核准的放行动作。工单在 `open-order` 时记录 `channel`（`duty-system` 或 `paper-transcript`）、渠道原编号 `channelRef` 和原经办人 `channelHandler`。

- `desk flag-similar`：品类相同、数量接近的两份请求只生成 `pending` 待确认关联，不会自动取消或合并任何独立请求；待确认期间两边仍可各自预约和签发。
- `desk request-association`：独立经办依据两边各自的**可信签名凭据**（渠道公钥验签）认定属于同一项办理，随后用 `desk decide-association` 判定 `link`（并单）或 `reject`（驳回）。相似依据不能直接并单。
- 并单后只有主办请求保留一项可执行资格：从属的未下发预约释放、已下发许可撤销并进入复核；从属请求不能再独立预约、签发或关闭。从属终端已产生的真实凭单，其回执仍按原许可、原终端来源登记和复核，凭单与回执不会挪给主办单。
- 若两边都已有确凿的 `produced` 交付证据（含回执迟到与再次判定相遇），关联转入 `conflicting`，保留冲突和两个出处供独立裁决，绝不把两份实做合并成一份。
- `desk correct-association`：后续证据证明两单本来独立时更正为 `split`，仅恢复各自确实尚可执行的部分（如仅因并单撤销、且尚无回执的许可恢复可执行）；已分属某次原办理的凭单或回执保持原归属，不挪动。
- `desk association`、`desk association-explain`、`desk association-page`、`desk order-associations` 让经办人查看两个原始渠道、当前是否共用一项可执行资格，以及原许可和实做结果的归属。同一请求同时进入两个未决关联由数据库级唯一约束在跨进程下阻止。

`npm run association-acceptance` 使用临时调度库和两个独立本地终端，以实际签发的合成请求演练相似待确认、可信凭据并单、回执迟到触发冲突、再到更正恢复的完整过程。
