# 席位偏好语义工作台

客服收到自由书写的中文席位留言时，可以先核对旅客、行程和表达的态度，再把带有原文依据的偏好转给订座人员。工作台保存工单与处理记录，所有交接都只是偏好说明。实际席位由订座人员按剩余席位决定。

除按旅客登记的单人偏好外，工作台还把多人之间的**席位关系**办进工单：从“小谭和小纪坐一起”“阿华跟着小纪就行”“回程小谭和两人分开”“只在东站到北站这段同排”等正常留言中，保留具体成员、关系语义（`adjacent` 相邻、`row` 同排、`separate` 分开）、参照人（如“跟着”的对象）和适用的行程区间。关系是带完整成员名单的整体，不做“甲-乙相邻、乙-丙相邻所以甲-丙相邻”的传递推断；同一成员组合上互斥关系的区间重叠会进入复核，并保留双方表达与行程的溯源。复核确认的相邻组按整组交接，不会退化成各成员的半条单人关系。

## 本地使用

使用 Node.js 20 或更新版本。依赖已预装后，可以直接构建、测试和体验完整流程。

```sh
npm run build
npm test
npm run demo
npm start
```

服务默认监听 `127.0.0.1:3000`。可通过 `PORT` 和 `DESK_FILE` 选择本地端口与持久化文件。每份文件由一个服务进程使用。服务面向可信的本地操作员，角色由调用方传入。普通业务请求需包含 `X-Desk-User` 员工编号和 `X-Desk-Role`（`agent`、`editor`、`auditor`）。对写入操作使用 `Idempotency-Key`，原样重试会得到当时的回执。换内容提交应使用新的编号。

例如在工单登记前先预览留言：

```sh
curl -sS http://127.0.0.1:3000/analyze \
  -H 'Content-Type: application/json' -H 'X-Desk-User: desk-01' -H 'X-Desk-Role: agent' \
  -d '{"text":"小林去程请不要静音车厢","context":{"travelers":[{"id":"lin","aliases":["小林"]}],"legs":[{"id":"out","aliases":["去程"]}]}}'
```

分析结果包括候选、按旅客和行程划分的判读、多人席位关系 `relations`、关系冲突 `relationConflicts`、需要复核的原因与相关原文。用于定位的 `start` 和 `end` 是对原文字符串的 UTF-16 半开区间。一个没有单独登记旅客或行程的对象字段用 `*` 表示。登记了多个对象而未点名时，默认覆盖该维度的全部登记项。分号、句号、感叹号、问号或换行会结束前面建立的范围。引号内的转述保留候选出处供浏览，引述本身不形成可交接判读。

### 行程区间与席位关系

`context.legs` 除 `id` 与 `aliases` 外，还可以登记有先后次序的区间：

```json
"legs": [
  {"id":"out", "aliases":["去程"], "from":"南站", "to":"北站", "order":1},
  {"id":"en",  "aliases":["东站到北站"], "from":"东站", "to":"北站", "order":2},
  {"id":"back","aliases":["返程","回程"], "order":3}
]
```

- `order` 是区间在行程中的次序；`from`/`to` 是车站名，工作台据此在站名链上计算区间是否重叠；也可用 `start`/`end` 登记有序坐标区间。别名本身是“东站到北站”这类范围表达时同样会被识别。
- 一条 `Relation` 含 `key`（形如 `relation/r1`）、`kind`（`adjacent`/`row`/`separate`）、`members`（具体旅客编号，按原文出现顺序）、可选 `anchor`（“阿华跟着小纪”中被跟随的小纪）、`legs` 与 `interval.range`（影响哪些区间）、`expression`/`clause`/`evidence`（关系用语、分句与全部出处）、`status` 与 `conflicts`。
- “两人/二人/两个人”等代称优先按同条留言中已出现的客群解析；三人团里“小谭和两人”会落地为其余两位。代称无法落地时关系为 `review`、原因 `unresolved_members`，复核问题代码 `relation_members`，需改正原文（修订工单）后重新判读。
- 两条关系在至少两名共同成员上语义互斥（相邻/同排 对 分开）且区间重叠时，生成 `relation_overlap` 冲突：`relationConflicts` 与复核问题同时给出两条关系的键、共同成员、重叠行程和双方原文出处。去程与回程等不重叠区间上的原话各自成立，不会互相拆组。
- 多人员关系由关系整体承接，同一表达不再拆成按旅客的 `adjacent` 单人判读；只有未指向组合的单人相邻意向（如“甲想要相邻座位”）仍走原有 `decisions` 与交接行，旧工单约定不变。

完整例子：

```sh
curl -sS http://127.0.0.1:3000/analyze \
  -H 'Content-Type: application/json' -H 'X-Desk-User: desk-01' -H 'X-Desk-Role: agent' \
  -d '{"text":"去程小谭和小纪坐一起，阿华跟着小纪就行；回程小谭和两人分开","context":{"travelers":[{"id":"tan","aliases":["小谭"]},{"id":"ji","aliases":["小纪"]},{"id":"hua","aliases":["阿华"]}],"legs":[{"id":"out","aliases":["去程"]},{"id":"back","aliases":["回程"]}]}}'
```

返回三条 `relations`：去程 `adjacent [tan,ji]`、去程 `adjacent [hua,ji]`（`anchor:"ji"`）、回程 `separate [tan,ji,hua]`，无冲突，`triage` 阶段为 `ready`。

## 常用入口

| 操作 | 用法 |
| --- | --- |
| 留言预览 | `POST /analyze` 接收 `text`、可选 `context` 与词表 `version` |
| 整批预览 | `POST /intake/preview` 接收带 `id` 的 `messages` 与可选 `version`，汇总可处理、待澄清、原文待编辑和无明确意向 |
| 登记来件 | `POST /cases` 接收 `id`、`text` 与可选 `context`，保存首版及当时采用的词表 |
| 修改来件 | `POST /cases/:id/revisions` 接收当前版本号 `expected`、完整 `text` 和可选的更新范围 |
| 复核来件 | `GET /cases/:id/triage` 查看补问，`GET /cases/:id/reviews` 列出待办与已完成处理，`GET /cases/:id/relations` 查看当前版本的关系、冲突与复核状态；`POST` 写入 `expected`、`key`、`action`、`reason`，确认时同时给出 `candidate`、`polarity`、`evidence`。关系复核的 `key` 为 `relation/rN`，确认时 `candidate` 取关系 `id`，`evidence` 须覆盖关系表达（如“坐一起”“同排”“分开”） |
| 生成交接 | `POST /cases/:id/handoffs` 接收交接 `id` 和工单版本 `expected`。交接含原有 `lines` 单人偏好与 `relations` 整体关系（完整成员、参照人、适用区间与出处）；仍有待复核项时返回 `review_pending`，两组重叠冲突关系都被保留时返回 `relation_overlap`。已有交接可通过 `GET /cases/:id/handoffs/:handoffId` 按原版本查阅 |
| 词表管理 | `GET /policies` 查看版本，维护人员用 `POST /policies` 登记完整词表，再用 `POST /policies/:version/activate` 和 `expected` 指定旧版本后启用 |
| 回归检查 | `POST /compare` 对比同条留言使用两个词表的判读和出处；工单用 `GET /cases/:id/policy-impact?version=...` |
| 语料校验 | `POST /quality/annotations` 接收 `documents`，每条含 `id`、`text`、`context` 和按标注人分开的 `ballots`。结论和原文依据均一致的记录可以转成带人工标签的语料 |
| 词表验收 | `POST /quality/score` 接收 `samples`，从人工标注计算覆盖、误判和出处命中。 `POST /quality/qualification` 接收 `from`、`to` 和 `cohorts`，可按强偏好反转、漏判、原文依据丢失和新增人工复核设定退化上限 |
| 用语覆盖 | `POST /quality/coverage` 接收 `messages`，查看未命中短句及未匹配到席位意向的修饰词 |
| 操作记录 | `GET /audit` 可按 `after`、`limit` 和 `subject` 查版本及业务操作 |

复核中的 `key` 对应分析输出，例如 `quiet/lin/out`，多人关系则是 `relation/r1`。确认单人判读时引用的原文必须覆盖所选候选的席位表述；确认关系时依据必须覆盖该关系的表达。没有可确认的项可标记为 `dismiss` 并说明原因。工单发生修订后按新版本重新判读，历史复核和交接仍可查。客服改正代称或缩短关系覆盖区间后，新版本中已无冲突的个人偏好与仍成立的关系可以直接办理；旧版本的复核与交接保持可查。现有用例与演示采用合成留言。

## 关系能力的行为约定

- **只记录原话显式给出的组合**：协调短语（“小谭和小纪”）、跟随表达（“阿华跟着小纪”）、枚举（“甲、乙、丙”）和可落地的数量代称（“两人”）形成关系；不会把相邻边做传递闭包，也不会把一条三人分开要求展开成推断边后再回填相邻关系。
- **冲突按区间重叠判定**：关系保留各自指向的登记行程与站间范围；只有成员组合至少有两人重合、语义互斥且区间重叠时才要求复核，冲突回执列出是哪些表达（`evidence`）与哪段行程（`overlapLegs`/`ranges`）共同造成。
- **复核与交接核对组合**：关系复核以整条关系为单位；交接输出的 `relations` 每条都带完整 `members` 与 `legs`。若冲突双方都被确认保留，交接返回 `relation_overlap`；忽略其中一组或修订留言消除重叠后才能交接。
- **交付边界不变**：工作台交付的是席位关系要求与原文依据，座位的行列由真正订座的人员按剩余席位决定；所有交接仍带 `nonBinding: true`。

## 结构

`src/language` 管理规范化坐标、词表、分句与引述。`src/semantics` 处理修饰范围、旅客与行程、选项冲突、补问、多人席位关系（`relations.ts`：关系抽取、代称落地、区间几何与重叠冲突）以及语料质量。`src/workbench` 提供本地接口、工单修订、交接和操作记录，文件内的业务变更与请求回执一同原子写入。
