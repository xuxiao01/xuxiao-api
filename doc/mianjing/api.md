# 面经台接口

基础路径：`/api/mianjing`。除游客入口外，需要 `Authorization: Bearer <token>`。

管理员复用 `POST /api/auth/login`，随后请求 `/me`。服务端配置 `MIANJING_ADMIN_USER_ID=2`，只有对应账号可进入；其他已有账号返回 403。账号被删除或 Token 无效时返回 401。其他产品的认证、注册不变；面经前端不提供注册入口。

游客通过公开 `POST /api/mianjing/auth/guest` 获取 `{token,expiresIn:3600}`。不创建账号或会话表。JWT 使用独立 `MIANJING_GUEST_JWT_SECRET`、HS256、audience/issuer=mianjing、purpose=mianjing、role=guest，一小时过期。密钥至少 32 字符且不得与既有 JWT_SECRET 相同；未就绪返回 503。游客只读，所有写接口 403，游客 Token 无法通过其他产品的 JWT 校验。

响应沿用 `{ success: true, data }` 与 `{ success: false, message }`。JSON 字段为 camelCase，时间为 UTC ISO 字符串。新建返回 201，读取、编辑与删除返回 200；400 参数错误，401 未登录或账号失效，403 无写权限，404 资源不存在，409 业务状态或版本冲突，413 超过 2 MiB。备忘录使用 updatedAt 校验版本。

## 表与字段

### mianjing_questions

| JSON / 数据库字段        | 类型           | 规则                                                      |
| ------------------------ | -------------- | --------------------------------------------------------- |
| id                       | UUID           | 服务端生成                                                |
| title                    | TEXT           | 去首尾空白，1–10000 字符                                  |
| category                 | ENUM           | 八股／手撕／算法／场景题                                  |
| tags                     | TEXT[]         | 知识点，默认 []，最多 100 个，每个 1–100 字符，去空白去重 |
| companyIds / company_ids | UUID[]         | 默认 []，保留顺序，去重，最多 500 个                      |
| priority                 | ENUM           | 高／中／低，默认中                                        |
| mastery                  | ENUM           | 不会／模糊／基本掌握／熟练，默认模糊                      |
| organized                | BOOLEAN        | 默认 false                                                |
| baseCount / base_count   | BIGINT         | 手动补充次数，默认 0，不直接通过请求修改                  |
| createdAt / created_at   | TIMESTAMPTZ(3) | 服务端创建时间                                            |
| updatedAt / updated_at   | TIMESTAMPTZ(3) | 最近修改时间                                              |

`totalCount = baseCount + recordCount`，均以非负 JavaScript 安全整数返回，不直接序列化 BigInt。普通编辑不修改次数。修改总次数时按事务内最新记录数计算 baseCount，不能低于记录数。创建记录若导致总次数超过安全范围，整个操作失败。

### mianjing_companies

`id UUID`、`name VARCHAR(100) UNIQUE`、`palette ENUM`、`sort_order INTEGER`、`enabled BOOLEAN`。

palette 为 `teal/orange/yellow/red/coral/blue/purple/gray/white/black`。排序由配置数组顺序产生；仅维护公司，不管理历史别名或版本。名称区分大小写，去除首尾空白后必须唯一。

### mianjing_occurrences

`id UUID`、`question_id UUID`、`company_id UUID`、`content TEXT`、`created_at TIMESTAMPTZ(3)`、可空 `recruitment_type ENUM`、可空 `round ENUM`。

content 最多 200000 字符，去首尾空白、保留内部换行。快速新增必填，编辑允许清空。招聘类型和轮次必须同时为空或同时存在，仅在新增题目的来源中设置，不提供后续修改这两项的接口。

同题同公司可以出现多次，没有组合唯一限制。question_id 外键级联删除，company_id 外键禁止公司被物理删除。题目的 company_ids 数组由服务层校验；不增加关联表。

## 接口总览

| 方法   | 路径                       | 权限   | 作用                 |
| ------ | -------------------------- | ------ | -------------------- |
| POST   | /auth/guest                | 公开   | 获取一小时游客 Token |
| GET    | /me                        | 登录   | 当前账号与权限       |
| GET    | /questions                 | 登录   | 服务端列表           |
| GET    | /questions/:id             | 登录   | 详情与记录           |
| GET    | /company-catalog           | 登录   | 完整公司库           |
| POST   | /questions                 | 管理员 | 新增题目             |
| PATCH  | /questions/:id             | 管理员 | 标准信息编辑         |
| PATCH  | /questions/:id/meta        | 管理员 | 标签、状态、总次数   |
| POST   | /questions/:id/occurrences | 管理员 | 快速记录             |
| PATCH  | /occurrences/:id           | 管理员 | 编辑内容             |
| PUT    | /company-catalog           | 管理员 | 保存完整公司库       |
| DELETE | /questions/:id             | 管理员 | 直接删除题目与记录   |
| DELETE | /occurrences/:id           | 管理员 | 直接删除一条记录     |

## 读取

### GET /me

data：`{role:"admin"|"guest",user:{id,email,username}|null,isAdmin,canEdit}`。游客 user=null、isAdmin=false、canEdit=false；管理员两项权限均为 true。

### GET /company-catalog

data：`{ items: [{ id, name, palette, sortOrder, enabled }] }`。包含停用公司，按 sortOrder、id 稳定排序。初始为空，由管理员配置；不会自动填充演示数据。

### GET /questions

参数：`search`、`category`、`company`（UUID）、`mastery`、`organized`（字符串 true/false）、`sort`（priority/count/updated，默认 priority）、`page`（正整数，默认 1）、`pageSize`（10/20/50，默认 20）。非法值返回 400，不接受未知参数。

搜索按空白拆词，各词必须分别命中标题、知识点、公司标签名称或出现内容中的至少一处；英文忽略大小写，%、_、反斜杠按字面匹配。实际来源公司不代替独立公司标签参与公司筛选。标题命中的词数优先，再按所选排序，最后按 ID 排序。

priority 排序沿用前端：优先级权重×10＋掌握程度权重，再按总次数降序。updated 按最近修改时间降序，count 按总次数降序。

```json
{
  "success": true,
  "data": {
    "items": [],
    "total": 0,
    "page": 1,
    "pageSize": 20,
    "usedCompanyIds": []
  }
}
```

items 每项包含题目全部标准字段，以及 `companies`（按 companyIds 顺序的公司对象）、`recordCount`、`totalCount`，不返回记录正文。usedCompanyIds 从整库标签数组去重取得，不随本次搜索筛选缩小；停用但仍被使用的公司仍可筛选。超出最大页码时自动返回最后有效页，空列表页码为 1。

### GET /questions/:id

data：`{ question, occurrences }`。question 与列表题目结构相同。每条 occurrence 包含 `id/questionId/companyId/company/content/createdAt/recruitmentType/round`，按记录时间降序、ID 升序；快速记录的招聘类型和轮次为 null。不返回答案、复习或版本字段。

## 写入

所有请求严格校验字段，未知字段返回 400。公司 ID 统一为小写 UUID。

### POST /questions

```json
{
  "title": "实现并发请求调度器",
  "category": "手撕",
  "tags": ["Promise", "并发控制"],
  "priority": "中",
  "mastery": "模糊",
  "organized": false,
  "source": {
    "companyId": "00000000-0000-4000-8000-000000000001",
    "recruitmentType": "暑期",
    "round": "一面"
  }
}
```

title、category 必填，其他标准字段使用上面的默认值。source 整体可省略；提供时三项必须完整，公司必须存在且启用。事务创建题目、第一条空内容记录，并把公司 ID 放入标签数组；省略来源时仅创建题目、次数为 0。返回新题目摘要。

### PATCH /questions/:id

只允许 `title/category/tags/priority/mastery/organized`，至少一项；未提交字段保持原值。返回更新后的题目摘要，不改变公司数组、记录或次数。

### PATCH /questions/:id/meta

至少提交 `companyIds/mastery/organized/totalCount` 中的一项。例如：

```json
{ "companyIds": [], "mastery": "熟练", "organized": true, "totalCount": 8 }
```

companyIds 可以清空，不影响来源记录或次数。已停用且当前仍选中的公司可保留或移除，但移除后不能重新添加；不存在的 ID 拒绝。totalCount 仅接受 0–9007199254740991 的整数，按最新明细数校验下限。返回更新后的题目摘要。

### POST /questions/:id/occurrences

```json
{
  "companyId": "00000000-0000-4000-8000-000000000001",
  "content": "这次具体怎么问，包括变形和追问"
}
```

公司、非空内容必填。禁止提交 recruitmentType、round 等其他字段；服务器生成时间，招聘类型与轮次均为 null。每次成功提交独立增加一条记录和一次计数，不按公司或内容合并。同时把公司 ID 补入标签数组并去重。返回新记录。

### PATCH /occurrences/:id

只接受 `{ "content": "修改后的内容" }`，允许空字符串。公司、招聘类型、轮次和创建时间不变；更新所属题目的 updatedAt，不新增记录。返回更新后的记录。

### PUT /company-catalog

```json
{
  "items": [
    {
      "id": "00000000-0000-4000-8000-000000000001",
      "name": "腾讯",
      "palette": "blue",
      "enabled": true
    },
    {
      "id": "00000000-0000-4000-8000-000000000002",
      "name": "百度",
      "palette": "white",
      "enabled": true
    }
  ]
}
```

客户端为新增公司生成 UUID；items 顺序即显示顺序，不提交 sortOrder。最多 500 家，不允许名称或 ID 重复，不能遗漏已存在公司，停用请提交 enabled:false。初始空库允许空配置；存在公司后不能通过空数组删除。

改名、配色、排序、启停一次事务保存，名称互换也支持。题目及记录通过 ID 读取新名称，无需复制更新。没有版本校验；提交涉及的修改以最后一次成功保存为准，但旧窗口遗漏其他窗口新增的公司会被拒绝，需要重新加载公司库。

### DELETE

删除题目时外键级联删除记录，保留公司库；删除单条记录时保留 baseCount 和题目公司标签，按剩余记录重新计算总次数。不存在返回 404，不提供恢复接口。成功 data 为 `{ id }`。前端应在实际删除前确认，成功后刷新列表、详情和分页。

## 并发与事务

写事务通过面经专属 PostgreSQL advisory lock 协调，不增加设置表，也不锁其他产品的业务表。对次数、公司启用状态和数组修改均读取事务内最新数据。公司库保存、新增题目与来源、新增记录与标签补入、修改次数及删除分别原子完成。

前端新增提交期间应禁用重复操作，不自动重试 POST；每次成功 POST 都会独立计次。事务失败不会保留部分数据。

## GET /health（公开）

返回 `{success:true,data:{status:"ready",apiVersion:1,commit:"40位SHA",capabilities:["personal-data-v1","focus-allocations-v1","focus-subtasks-v1","focus-account-v1","focus-multi-parent-v1","memos-v1","notebook-tags-v1"]}}`。检查管理员配置、独立游客密钥、共享题库和个人数据表，以及分配、子任务、备忘录、做题本类型关联表和力扣序号字段。未就绪返回 503 和通用提示。

## 个人做题本与专注数据

以下接口使用同一响应格式。登录身份需要通过面经台管理员校验，数据只从当前账号读取。未登录返回 401，游客或其他登录账号返回 403，越权访问资源返回 404。

| 方法与路径 | 请求与返回 |
|---|---|
| GET /notebooks | 返回题本卡片，包含 id、name、cover、createdAt、problemCount。 |
| POST /notebooks | 提交 name 和可选 cover，返回新题本卡片。 |
| GET /notebooks/:id | 返回题本卡片和按录入顺序排列的 problems。 |
| PATCH /notebooks/:id | 提交 name 或 cover，返回更新后的题本卡片。 |
| DELETE /notebooks/:id | 删除题本及本内题目。 |
| POST /notebooks/:id/problems | 提交 title、HTTPS 力扣题目链接 url，可选 leetcodeNumber 和 typeIds。返回新增题目。 |
| PATCH /notebooks/:id/problems/:problemId | 提交 leetcodeNumber、typeIds 中的至少一项，返回更新后的完整题目。 |
| PATCH /notebooks/:id/problems/:problemId/progress | 提交 `{ kind: 'increment' }`、`{ kind: 'count', count }` 或 `{ kind: 'mastery', mastery }`，返回更新后的题目。 |
| GET /notebook-types | 按录入顺序返回 id、name、problemCount。 |
| POST /notebook-types、PATCH /notebook-types/:id | 提交 name，返回题目类型。 |
| DELETE /notebook-types/:id | 删除该类型及其关联。其余类型保持原顺序，最后一个类型被移除后题目归为未分类。 |
| GET /focus-tasks | 返回 id、title、可空的 parentId、createdAt、completedAt，以毫秒时间戳表达时间。 |
| POST /focus-tasks | 提交 title 和可选 parentId。父任务必须是同账号一级待办任务。 |
| PATCH /focus-tasks/:id | 提交 title 或布尔值 completed，返回更新后的任务。 |
| DELETE /focus-tasks/:id | 有子任务时返回 409。删除任务后保留历史任务名称及父任务快照。 |
| GET /focus-records | 按结束时间倒序返回有效记录。默认返回数组，传 `?versioned=1` 返回同一快照中的 `{ recordsRevision, records }`。 |
| PUT /focus-records/:id | 路径使用客户端生成的本轮 UUID。提交毫秒时间戳 openedAt、endedAt、实际 elapsedMs、mode、status。单任务可提交 task（id、title），多任务提交 allocations（每项包含 id、title、percent，比例合计 100）。为子任务计时时可附 parentTask（id、title）。服务端结算并返回 reward。初次保存返回 201，重复提交返回原记录和 200。 |
| DELETE /focus-records/:id | 从明细和统计移除此轮。已删除 ID 的旧 PUT 返回 410。 |

题本详情、新增题目、修改题目及保存进度的题目对象均包含以下字段。

- `leetcodeNumber` 为 1 至 2147483647 的整数或 null。新建时前端根据题目名或所粘贴的链接文字建议编号，提交时以用户输入为准，未提交则为 null。PATCH 传 null 可清空，省略则保留原值。
- `typeIds` 是按选择顺序排列的 0 至 3 个不重复的本账号类型 UUID。PATCH 传入数组即整体替换，传 [] 表示未分类，省略则保留原值。每个参与关联的类型都计入该题的引用数。筛选时只要包含目标类型即命中。
- `typeId` 兼容旧客户端，返回首个类型或 null。POST 仍可只传 typeId，同时提交时须与 typeIds 的首项或空数组对应的 null 一致。PATCH 不接受旧字段或标题、链接及进度字段。
- 非法格式、重复类型或超过上限返回 400。题本、题目或任意类型不存在或不属于当前账号时返回 404，整次修改不生效。

掌握程度可取 poor、fair、good 或 null。计时模式可取 count-up、countdown。正常完成使用 completed，倒计时提前结束使用 ended-early。关联任务删除后，历史可返回 task.id 为 null、task.title 为原名。删除接口成功响应中的 data 为 null。

父任务的子任务全部完成后，再手动完成父任务。恢复已完成父任务后可恢复或添加子任务。对违反这些要求的操作返回 409。历史父任务归属按快照计算。历史混合记录的 `parentTask.elapsedMs` 为本父任务获分的用时，省略时计入整轮用时。该字段只在读取时返回。

前端发布要求 `personal-data-v1`、`focus-allocations-v1`、`focus-subtasks-v1`、`focus-account-v1`、`focus-multi-parent-v1`、`memos-v1` 和 `notebook-tags-v1` 均就绪。


### 账号计时与 Mac

| 方法与路径 | 行为 |
|---|---|
| GET /focus-session | 返回账号当前阶段、版本、服务器时间、设置和本轮快照。额外的 `recordsRevision` 是账号历史版本字符串，与操作所用的 `revision` 独立。 |
| POST /focus-session/actions | 提交动作和当前 `revision`。暂停、继续、结束、确认和放弃附带 `roundId`。冲突返回 409，客户端先刷新状态。 |
| POST /focus-devices/authorize | 管理员在网页确认 PKCE `challenge`，授权五分钟内可兑换一次。 |
| POST /focus-devices/exchange | Mac 使用仅存于自身内存的 `verifier` 换取设备凭据，待确认或已经使用时返回 404。 |
| GET /focus-devices | 管理员查看有效授权。 |
| DELETE /focus-devices/:id | 管理员撤销指定 Mac。设备也可以调用 `DELETE /focus-devices/current` 撤销自身。 |

设备凭据可读取计时状态，并提交开始、暂停和继续。结束、确认和放弃由网页完成。首次使用账号计时后，旧版保存接口仍可重试已存在的记录。新记录通过账号计时写入。

结算时可在 `POST /focus-session/actions` 的 `save` 动作中传入可选的 `additionalTaskIds`。只允许补选当前账号本轮已选父任务下未完成的子任务，不能与计时快照或本次补选中的其他 ID 重复。任务总数上限为 1000。省略该字段时沿用原有保存方式，下一轮勾选状态不受影响。

多任务模式通过 `configure` 设置 `selectionMode: "multi"`、`selectedParentIds` 和 `multiExcludedSubtaskIds`。切回 `single` 保留多任务配置。要求至少两个未完成的一级任务，每组至少选一个未完成子任务，无可用子任务时直接计入父任务。开始后每项携带 `parentTask` 快照，直接计时项与父任务 ID 相同。返回的 `taskLabel` 和 `canStart` 可供 Mac 使用。

```json
{"action":"configure","revision":0,"selectionMode":"multi","selectedParentIds":["016bd9ea-5486-44bc-b8d0-f5ebfe627329","879eba40-349f-4245-a111-a253aecbb064"],"multiExcludedSubtaskIds":[]}
```

多任务保存时用 `taskShares` 替代 `shares`，如 `[{"id":"016bd9ea-5486-44bc-b8d0-f5ebfe627329","percent":70},{"id":"879eba40-349f-4245-a111-a253aecbb064","percent":30}]`。每个参与项（含补选）恰好出现一次，整数百分比合计 100，顺序不限。响应中 `record.allocations` 每项保留 `parentTask`，只产生一条专注记录。

单任务模式下，原快照中只有一项时，可将 60 秒按 70% 和 30% 分给原任务和补选任务。

```json
{"action":"save","roundId":"016bd9ea-5486-44bc-b8d0-f5ebfe627329","revision":3,"elapsedMs":60000,"additionalTaskIds":["879eba40-349f-4245-a111-a253aecbb064"],"shares":[70,30]}
```

成功后返回 `data.session` 和 `data.record`，其中 `record.allocations` 按原快照顺序再加补选顺序排列，包含服务端确认的任务 ID、名称和百分比。比例数目或总和错误返回 400，补选任务已失效返回 409，保留待确认轮次。

## X² 备忘录

联调前先检查 `GET /api/mianjing/health` 返回的 `capabilities` 包含 `memos-v1`。下表路径相对于 `/api/mianjing`，使用现有管理员 Bearer Token。由后端确定账号，禁止传入 `userId`。云端初始列表为空，不导入浏览器历史数据。游客继续使用本地便签。

### 接口与请求体

| 方法与路径 | 参数或 JSON 请求体 | 成功响应中的 data |
|---|---|---|
| GET /memos | 见下方查询参数 | `{items, total, page, pageSize}` |
| GET /memos/:id | UUID，包括已撕下的便签 | 便签 |
| POST /memos | `{content}` | 新便签，HTTP 201，手动位置为 0 |
| PATCH /memos/:id | `{updatedAt, content}`，提交完整内容，支持改色、编辑和勾选 | 更新后的便签 |
| PATCH /memos/:id/position | `{updatedAt, position}` | 移动后的便签 |
| POST /memos/:id/archive | `{updatedAt}` | 已撕下的便签，保留原位置 |
| POST /memos/:id/restore | `{updatedAt, placement}` | 贴回后的便签 |
| DELETE /memos/:id | JSON 请求体 `{updatedAt}`，仅允许永久删除已撕下的便签 | `null` |

### 新建与返回示例

请求 `POST /api/mianjing/memos`，使用 `Content-Type: application/json`。

```json
{
  "content": {
    "title": "个人项目",
    "mode": "list",
    "color": "#FFF1A8",
    "lines": [
      { "text": "完成接口", "done": true },
      { "text": "联调前端", "done": false }
    ]
  }
}
```

成功返回的单张便签与列表中的每个元素使用同一结构。

```json
{
  "success": true,
  "data": {
    "id": "79ff65da-1094-4d39-b814-e35092d13b41",
    "content": {
      "title": "个人项目",
      "mode": "list",
      "color": "#FFF1A8",
      "lines": [
        { "text": "完成接口", "done": true },
        { "text": "联调前端", "done": false }
      ]
    },
    "position": 0,
    "createdAt": "2026-12-15T08:15:00.000Z",
    "updatedAt": "2026-12-15T08:15:00.000Z",
    "archivedAt": null
  }
}
```

四个内容字段均必传。无标题时传空字符串，标题会去除首尾空白。选择子任务只复制名称。模式为 `text` 或 `list`，文字便签也用 `lines`，每行传字符串 `text` 和布尔值 `done`，至少一行含非空白内容。可选颜色为 `#FFF1A8`、`#FFD6DF`、`#CDE7FF`、`#CCF0D4`、`#E4D9FF`、`#FFD9B3`。

### 分页、排序与撤销

- `GET /api/mianjing/memos?page=1&pageSize=12&sort=newest&archived=false&keyword=项目`。页码从 1 开始，默认每页 12 张，手机传 6，最大 100。默认关键词为空。超出末页返回空数组和真实总数，前端可据此回到最后一页。
- `keyword` 最多 1000 字符，去除首尾空白，按字面匹配标题与全部行文本，忽略英文大小写。只统计当前账号、状态及关键词匹配的便签。
- 默认 `sort=newest` 按创建时间倒序，编辑不改变创建时间。`sort=manual` 按全局位置升序。传 `archived=true` 时只返回已撕下便签，固定按撕下时间倒序。排序值相同按 ID 升序。
- 移动时传未撕下列表的全局目标下标，从 0 开始。在手动排序且无搜索条件时可用 `(page - 1) * pageSize + 页内下标`。跨页移动也使用同一接口。
- 撕下后取响应中的新 `updatedAt`。6 秒内撤销传 `placement: "original"`，原位置超出范围时放在末尾。从抽屉贴回传 `placement: "first"`，放在手动顺序最前。6 秒是界面提示时长，服务端长期保留已撕下便签。
- 创建、移动、撕下和恢复会更新受影响便签的位置与版本。操作成功后刷新相关列表。客户端展示时间可转为本地时区，写入时原样传回服务端给出的毫秒级 UTC `updatedAt`。

### 错误处理

失败响应示例为 `{"success":false,"message":"便签已更新，请刷新后重试"}`。400 表示参数、内容或排序位置无效，413 表示请求体超过 2 MiB。未登录返回 401，游客和未获授权的账号返回 403。资源不存在或不属于当前账号时返回 404。

版本过期、重复撕下、编辑已撕下便签或永久删除未撕下便签返回 409。前端应保留未提交草稿并重新获取详情，让用户确认后再保存，避免用旧内容覆盖其他设备的新修改。新建请求超时后先刷新列表，避免重复创建。

## AI 模型管理与手动分配

当前版本暂停 AI 归因，无需为这次变更迁移或重算数据。模型管理就绪时，`/health` 返回 `ai-configs-v1`，不再声明 `focus-ai-v1` 和 `focus-ai-v2`。计时、手动分配、起止校正和设备登录不依赖归因。旧任务改名保留原有归因说明，结算忽略旧草稿中的会话纠正。

归因和项目映射路径、设备索引及归因授权接口统一返回 HTTP 410。已配对的旧 Mac 仍可收到自己的原有 `aiGrant` 标记以保留本地索引，不再收到工作指令。服务端停止恢复、补算和生成建议，临时作业沿用原有到期清理。若将来恢复归因，需重新获得对话发送许可，不能沿用模型连接测试的确认。

首次部署需执行 20261226000000_focus_ai 增量迁移并重新生成 Prisma 客户端。部署环境单独注入 MIANJING_AI_MASTER_KEY，使用随机 32 字节的 Base64 编码。该值与密文分开备份，替换前需重加密已有密钥。缺失时普通计时照常可用。服务仅支持可解析到公网 IPv4 的 HTTPS 地址，不跟随跳转。对话经过本机过滤后仍可能含业务信息，禁用反向代理和 APM 的请求体、响应体和认证头采样。

下列路径均相对 /api/mianjing。网页登录需要管理员账号。设备请求需独立的配对凭据。

本地调试如果系统代理使用 198.18.0.0/15 虚拟地址，可在预览进程同时设置 `NODE_ENV=development` 和 `MIANJING_LOCAL_OPENAI_FAKE_IP=1`。仅适用于手动输入密钥且地址严格为 `https://api.openai.com/v1` 的查询与测试。保持 TLS 证书验证、地址固定与禁止重定向。正式服务和已存储密钥不使用此选项。

- POST /ai/models 按 OpenAI 兼容协议请求服务商的 GET /models，返回去重排序的 models 数组。POST /ai/test 额外传 model，发送固定 ping 测试 Chat Completions 并返回 ms。测试可能消耗额度。列表中的模型不一定都支持对话。
- 两个接口均需管理员身份。请求体传 baseUrl 和临时 key，或传 baseUrl 和已启用、已授权的本人配置 id。保存的密钥仅能用于原地址。两种操作都不写配置、不读取对话、不自动切换备用模型。上游错误不会原样返回。
- GET /ai/configs 返回按优先级排序的配置和尾号。POST /ai/configs 新增，PATCH /ai/configs/:id 修改（原地址不变时可省略 key），DELETE 删除。更换地址需新密钥和接收方确认。PUT /ai/configs/order 提交完整的 ids 数组。POST /ai/configs/:id/test 使用固定测试消息，返回 ms。

### 已停用的归因协议（保留供维护）

以下归因接口和本机工作空间说明记录停用前的行为。

- Mac 使用 POST 或 DELETE /focus-attributions/device/grant 开启或关闭授权。网页可用 DELETE /focus-devices/:id/attribution 单独撤销。GET /focus-devices 的 attribution 表示是否授权。
- 兼容模式（未传 background）下，POST /focus-attributions 创建分析，返回 202 和 jobId。GET /focus-attributions/:id 查询，DELETE 取消。只接受当前 review 轮次，有效期内设备有 15 秒领取。索引客户端准备时间最多 300 秒，普通读取最多 120 秒，首个分块进入模型处理后另计 120 秒，后续分块不延长截止时间。仅在摘要成功后返回结构化结果，五分钟过期，结算和撤销会清理。
- Mac 在计时同步收到 aiWaiting 后，携带 grant 调用 POST /focus-attributions/device/claim。按返回的 spans 检索，使用 POST /focus-attributions/device/:id/evidence 逐块提交 grant、ticket、events、last。每块消耗一次 ticket。关闭授权、草稿变化或上传失败时放弃本次结果。
- 兼容模式下，每次模型调用最多等待 40 秒，同一分块的主备模型合计最多 85 秒，所有分块仍共用 120 秒的模型处理时间。仅 evidence 上传接口将网关读取超时放宽到 100 秒，Mac 的请求超时为 110 秒。任一分块失败均不回填部分比例。
- 后台模式在原 POST /focus-attributions 请求中加上 `"version":2,"background":true`。返回 202 和 jobId。领取及索引准备时间沿用兼容模式。第一块有效证据提交后开始计时，上传接口只确认接收，分析在服务端继续。单轮最多 8 分钟、24 次模型调用，每批首次尝试加最多 3 次重试。先处理各批首次尝试，再补算失败部分。
- GET /focus-session 的网页响应带 attribution 摘要，未分析时为 null。GET /focus-attributions/:id 查询详情，status 依次为 waiting、preparing、reading、processing，结束为 done、partial 或 failed。progress 包含 completed、total、calls、deadline、ranges 等。partial 有建议时返回 result 且 auto 为 false。关闭弹窗不取消，显式 DELETE 才停止。结果在首次结束后最多保留 24 小时，补算不续期。保存、放弃或撤销授权清理结果。
- canRetry 为 true 时，POST /focus-attributions/:id/retry 提交当前 run 和新 UUID，例如 `{"run":1,"requestId":"85daa303-fb1c-4ae1-bdc9-69b067284390"}`。返回 202 和原 jobId。网络重发沿用同一 requestId。补算沿用单轮限额并保留已完成批次，轮次或授权不匹配时返回 409。
- Mac 1.5 在 claim 传 `"selective":true`。服务端确认 selective 后，首次上传的第一块附 manifest，补算按 retryKeys 在本机筛选。Mac 1.4 可按原范围重新上传，由服务端排除已完成的对话。后台模式复用现有 result JSON，仅暂存结构化进度和结果。对话正文只在单个 Node 进程的内存中处理，部署需保持单进程。重启后可从已完成批次恢复，其余证据需重新从 Mac 获取。
- Mac 1.5 build 7 及以上支持精简上传。后台 V2 任务的 POST /focus-attributions/device/claim 请求示例为 `{"grant":"0f1d5a6e-7fc1-4543-b2da-2a72b7c7340e","selective":true,"compact":true}`。仅在响应确认 compact 时使用此格式，同一任务补算沿用首次协商的格式。
- 每条用户提问可带一条同会话、同项目的回答摘录，按时间先后传输。提问在本机脱敏，超过 4000 个 Unicode 码点时留前 3000 和后 1000 个。回答事件保留原 at 和脱敏后的非空白长度 replyChars（UTF-16 单元数），如 `"role":"assistant","text":"建议先写清楚目标","replyChars":2000`。回答 text 最多 100 个 Unicode 码点。计算 turnKey 时，在带 replyChars 的事件行末加上冒号和十进制字数。示例测试可执行 `pnpm test:mianjing` 和配置独立测试库后的 `pnpm test:mianjing:integration`。
- 模型接收按会话配对的提问、可选回答摘要和任务线索。服务器依据时间戳、连续性和阅读长度分配时间。精简模式优先合并到单次请求，单批最多 48 轮，仍受 90,000 字节等预算约束。超过 10 轮的合并请求遇到超时、无效输出或内容过大时，按最多 10 轮拆分重试，继承已使用次数。无法判断归属时保留现有低置信度提示，不自动要求上传回答全文。
- 归因 V2 需要增量迁移 20261226010000_focus_intent。发布前检查 /health 返回 focus-ai-v2，旧版客户端仍可使用 V1。
- GET /focus-project-links 仅返回当前管理员的 projects（projectRef、taskId）和 threads（thread、taskId）。V2 分析片段返回 project、thread 和可选的 mapping（thread 会话例外、project 项目默认、purpose 工作目的、note 任务说明）。手动设置会话用途优先于项目默认，明确切换工作目的后按新分段计算。
- PUT /focus-project-links/threads/:ref 提交 taskId，首次创建还需分析返回的 receipt 和对应 roundId。DELETE 清除例外并回退到项目默认或自动判断。映射立即保存，独立于分配草稿和撤销操作。只能选本人待办子任务或独立任务。浏览器按账号保留最近 200 个会话的来源标识、显示名、时间及校验凭据，不缓存聊天正文。
- PUT /focus-project-links/:ref 提交 taskId 记住匹配，DELETE 清除。本轮无权重时不覆盖草稿。只有 POST /focus-session/actions 的 save 才写入记录，fromMs 和 toMs 需同时出现，响应 corrected 为真表示已校正。

示例配置与分析请求使用占位符，任务顺序与快照及补选顺序一致。

```json
{"name":"主力","model":"model-id","key":"placeholder","baseUrl":"https://example.invalid/v1","enabled":true,"approved":true}
```

```json
{"requestId":"<uuid>","deviceId":"<uuid>","roundId":"<uuid>","revision":4,"fromMs":1800000000000,"toMs":1800003600000,"elapsedMs":3600000,"draftVersion":"v1","shares":[{"id":"<uuid>","percent":50,"locked":false},{"id":"<uuid>","percent":50,"locked":false}]}
```

成功响应示例

```json
{"success":true,"data":{"jobId":"<uuid>"}}
```

### Mac 本机工作空间

- 带设备凭据访问 `GET /focus-session` 时，已授权设备会收到 `workspaceVersion: 1` 和 `aiJobId`。没有有效任务时编号为 null。设备发现任务已变更应取消旧分析。领取时可附加 `jobId` 以防迟到请求领取新任务，启用索引的客户端还发 `indexed: true`。准备阶段状态为 `preparing`，后续沿用 `reading` 和 `processing`。
- 设备用 `POST /focus-attributions/device/workspace` 上报 `grant`、可选的操作回执 `ack`、索引状态 `state`（off、building、ready、paused、error）、计数 threads、messages、roots、projects、bytes 和毫秒时间 since、updated。仅允许这些字段，不接收本机目录、会话文件或真实路径。
- 网页用 `GET /focus-devices` 查看本账号设备的 `workspace`。只返回状态、汇总和待处理动作，不返回 grant。状态超过 25 秒未刷新时省略 workspace。
- 网页用 `POST /focus-devices/:id/workspace` 提交 `{ "action": "initialize" }`。可选动作还有 add、pause、resume、rebuild 和 clear。客户端通过设备轮询中的 workspaceCommand 接收命令并回传编号。操作 20 秒内未领取可能失效。初始化及添加目录由 Mac 显式选择，清除需本机确认。成功提交仅表示已排队。
- 状态及待处理操作使用单服务进程内存，重启会丢弃，等待设备重新上报。多副本部署前需改为共享短期存储。索引与聊天正文不会作为工作空间状态写入服务器数据库。
- 分析失败状态增加 model_timeout、connection_error 和 provider_error。前端保留原草稿。检索权限仍与计时授权分离，旧客户端可以继续按次读取。

### 专注归因 V2

- 任务创建和编辑接受可选的 `attributionNote`，最多 300 个字符。提交空字符串可清空。分析候选包括本轮任务和至多 80 项当前账号未完成的其他叶任务。父任务说明随子任务提供。说明中不要填写凭据。
- 网页向 `POST /mianjing/focus-attributions` 传 `version: 2`。单项传一项 100% 的 shares。设备领取后仅在 V2 上传可选的过滤后会话名称 `threadTitle`。旧设备可以省略，未指定版本的调用沿用 V1。设置 `MIANJING_ATTRIBUTION_V2=off` 可停用新版请求。
- 模型只标注用户事件的目的、行为和转场。后端按有效区间处理阅读延续与重叠，返回毫秒字段 `direct`、`inferred`、`unmatched`、`shared`，以及分段 `segments`、建议加入的 `candidates` 和 `auto`。不同项目合并、对应依据不足、存在漏选、缺少两次实质交互、匹配覆盖低于 45% 或未匹配超过 10% 均只给建议。覆盖率不代表准确率。模型请求每次至多 78 秒，每批共 85 秒，V2 整轮模型预算 240 秒。
- 跨组加入后使用原 save 接口，传 `crossGroup: true`、`additionalTaskIds` 和按 ID 标识的 `taskShares`。服务端重新校验归属、未完成状态和总和，并保留各行父任务。未加入时仍可直接保存原单任务。
- 只有明确纠正并选择记住时，随 save 提交 `corrections: [{thread,taskId,receipt}]`。receipt 来自对应片段且绑定账号、本轮和会话。保存事务同时写入会话摘要和任务关系，删除任务级联清理。片段纠正不写目录映射，取消不写入。数据库迁移只新增可空说明列和关系表，不回填历史记录。

#### V2 时间估算与建议核对

同一有效时段、目录和会话内，连续消息相隔不超过 15 分钟、没有明确转场且至少两条实质发言指向同一任务时，允许补全行为相符的未分类段。发生补全时只预览。跨项目合并时核对各目录的用途。

对可见回复后的学习追问，最多向后检查 30 分钟。按回复长度和复述信号估算阅读区间，每次最多 12 分钟。普通讨论的上下文最多延伸 5 分钟。短指令及确认打断延伸，模型执行时间不单独计入。并发活动共用时间，普通推断与直接交互或连续阅读重叠时权重减半。所有区间都在有效专注段内截断。

分段新增可选字段 `studyMs`（推断的连续阅读毫秒数）、`instructions`（短指令和确认数）和 `recovered`（补回的消息数）。分段权重用于对未锁定的剩余比例做归一化，不代表实测分钟数。不保存回复正文。


### 历史同步与兼容性

先部署 `20261227000000_focus_records_revision` 迁移，再发布 API 和网页。旧记录无需回填。历史表触发器与记录变更在同一事务内更新账号版本，首次变更前版本为字符串 `"0"`。多次更新可能跳过多个版本，客户端仅比较是否相等。历史读取成功后才使用响应携带的版本，读取失败时保留之前的数据。

回退时先恢复旧网页和服务，可保留新增的表和触发器。旧接口返回数组或会话缺少历史版本时，网页兼容原轮询。若停用触发器，恢复后须让客户端重新获取历史。数据库迁移及回退需先在隔离库中验证。
