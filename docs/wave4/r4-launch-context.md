# R4 启动上下文补充(与 r4-audit-brief.md 一并阅读)

## 当前终态(审计时点)
- 全 12 场景已在 run-e2e 注册,独立验证全部 PASS 过;最终统一回归证据在 `docs/wave4/evidence/full-regression.json`
- s11 checkpoint 段有环境敏感性(详见验收报告 `s11_checkpoint_investigation` 节)——这是**已归档的产品设计交互(5s capture 预算)+ Windows 环境负载**问题,场景已含诚实加固(worker 预热+有界重试+取证),**不是伪造信号**;但若你复跑时遇到 s11 FAIL,需区分:(a) 取证信息齐全的降级(已知模式) vs (b) 新型失败(升级报告)
- s12 soak 默认 5 分钟;可用 `S12_DURATION_MS=90000` 缩短做抽查(但须在报告中注明非全时长)
- yanhuo-coder 在 epic 中有一处产品修复(MCP streamable-HTTP 熔断器),二进制已重建,`tests/integration/acp-binary.test.ts` 8/8 绿

## 环境事实
- Go: `C:\Go\bin\go.exe`,yanhuo-remote-v2 需 `GOTOOLCHAIN=go1.27.5` `GOSUMDB=sum.golang.org`
- bun: `C:\npm-global\node_modules\bun\bin\bun.exe`(PATH 里的 bun.exe 有 ENOENT 问题,用绝对路径)
- web 测试: `cd yanhuo-remote-v2/web && npx vitest run`(约 40s)
- 全量 Go -race 约 6 分钟;抽样可用 `go test ./internal/control -run 'TestWSTicket|TestRelayMakeBeforeBreak' -count=1`
- 工作区路径含 CJK 与空格,脚本内路径处理需注意

## 审计自由度
你可以重跑任何命令、读任何文件、质疑任何数字。唯一限制:不写 epic 文件(除你的报告)、不改任何测试/产物、不杀你不确定的进程(机器上可能有用户自己的进程)。
