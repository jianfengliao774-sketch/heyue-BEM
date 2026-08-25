# TapeOut 8 位 Johnson 计数器流片工具

这是一个锁定参数、默认失败关闭的 BNB Smart Chain 主网工具。它不会部署新的 Solidity 合约，而是分别调用两台现有处理器的：

```solidity
tapeout(bytes nl, uint32 nIn, uint32 nOut)
```

固定参数：

- 网表：`0x0100000a00000002000002010000030100000401000005010000060100000701000008010000090100000a`
- `nIn = 0`，`nOut = 8`
- 每台消耗：`1 NAND (tokenId=0) + 9 LATCH (tokenId=1)`
- TapeOut：`0xb1024b89886B9a34Aa4ff5F31C411D708b20a14C`
- Behemoth：`0x1F5Cb4aeaE1807Bf60c3b9C0D8aDBCC14e91f12C`

该网表对应官方题库 task #247「8 位约翰逊计数器」。本地模拟得到 16 状态周期；网表只有 10 个元件，属于优化方案。

两台处理器的 ERC-1155 彼此独立。两台都流片合计永久销毁 `2 NAND + 18 LATCH`，得到两枚不同处理器里的电路 NFT。

## 安全边界

- 私钥只通过 Windows 的隐藏输入读取一次，并写成加密 keystore；使用至少 24 位、由密码管理器生成的可打印 ASCII 口令。不要把私钥发到聊天、写入 `.env`、源码或命令行。
- 建议使用只放必要 BNB 和元件的独立钱包，不要使用主资产钱包。
- 广播前以及每次签名前，至少两家独立 RPC 都会核验 chainId、共同区块、Factory/Beacon/Implementation 地址及字节码哈希、CPU 注册关系、ERC-1155 地址、余额、静态调用和 gas；任一家失败或关键状态不一致都会停止。
- Factory 和 mining 合约当前都 `isSealed=false`。管理员仍可升级相关逻辑；任一实现 pin 变化时，本工具拒绝广播，必须重新审计。
- 两台目标的元件都已满铸。余额不足时不能靠 `mint` 补齐，只能先从对应持有人或市场取得。
- 默认按官网流程为每台先发 `commitDesign` 防抢跑，再等到独立 RPC 均看到 3 次确认后发 `tapeout`，共四笔交易。
- `commitDesign` 只保留防抢跑/挖矿登记路径，不保证首创排名或奖励；相同或更早的承诺可能已经存在。
- 广播日志和防抢跑 salt 追加写在受限 ACL 的 `secrets` 目录，并由单实例锁保护。签名交易会先持久化完整清单（不保存 raw signed transaction）再广播；若在此间中断，只允许重签并重发同一 nonce、calldata、费用和哈希，绝不盲目生成替代交易。
- 同一份签名会发送给独立 RPC；回执的交易哈希、区块、状态和事件日志必须一致，流片后 NFT 所有者、网表与元数据也会双源核验并等待 3 次确认。
- `setup.ps1` 使用冻结锁文件、禁用依赖安装脚本并检查 pnpm store；读取私钥/密码前还会要求 Node.js 22+ 和精确的 `ethers 6.17.0`，并拒绝会注入 Node 模块、削弱 TLS 或代理所有 RPC 的高风险环境变量。本地源码、PowerShell、Node 运行时和依赖文件未被篡改仍属于信任边界，请先审阅再输入私钥。

流片得到的是电路 NFT。`step(circuitId,state,inputs)` 本身是只读调用；若要让计数状态持续推进，需要把上一次返回的 `newState` 传入下一次，或另用协议的 Witness/beat 状态层。不要把“流片成功”理解成它会自动随区块永久计数。

## 使用

在 PowerShell 中进入本目录：

```powershell
git clone https://github.com/jianfengliao774-sketch/heyue-BEM.git
cd heyue-BEM
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\inspect.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\create-keystore.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\preview.ps1
```

`-ExecutionPolicy Bypass` 只作用于这一次子进程，不修改系统或用户的全局执行策略。请先审阅脚本内容再运行。

`preview.ps1` 必须显示 `READY TO REQUEST FINAL CONFIRMATION`。它不会读取密码、不会签名、不会发链上交易；如果发现先前交易已确认，它可能只更新本地恢复日志。

确认目标、余额、gas 和全部地址后，才运行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\broadcast.ps1
```

脚本会再次完整预检，要求输入一条很长的确认语，然后才隐藏读取 keystore 密码。不要在没有读懂预览的情况下确认。

## 本地验证

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\test.ps1
```

测试覆盖严格 keystore 元数据/KDF 校验、43 字节解码、`1 NAND + 9 LATCH` 计数、16 状态 Johnson 序列、完整 unsigned calldata、双 RPC 共识/脱敏、回执一致性和 exact-hash 中断恢复。

## 协议资料

- 官网：https://tapeout.net/
- 白皮书：https://tapeout.net/TapeOut-Protocol.pdf
- BNB Chain RPC 文档：https://docs.bnbchain.org/bnb-smart-chain/developers/json_rpc/json-rpc-endpoint/
- Factory：https://bscscan.com/address/0x68224F668083c29e9800Be2a646d42d18cedF7e2

链上实际状态优先于网站文案。当前 Factory 未封印，与“已经永久不可升级”的表述不一致。
