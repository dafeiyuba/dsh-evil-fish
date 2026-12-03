# 来源与许可证

原生统一服务使用根目录 MIT 许可证。安装包不包含旧插件运行入口或旧资料读取器。QQ 的纯协议与消息解析辅助保留 BSD-3-Clause 许可，因此整体标注 `MIT AND BSD-3-Clause`。

原插件的功能经验、迁移规则及表达原则参考以下来源；完整原许可与说明分别保存在 `legal/`：

| 来源 | 基线 | 许可 |
|---|---|---|
| Phant0Meow / dsh-meow-memory | 0.31.1 | MIT |
| Yuuyuko-uu / dsh-feiyu-mood | 0.5.0 | MIT |
| Nekomeow114 / dsh-tieba-scroll | 1.28.2 | MIT |
| mario841859784 / dsh-onebot | 0.9.6 | BSD-3-Clause |
| liuwenji007 / dsh-humanizer | a1f221630403496c00bbbbaa5814dd1b48c78438 | MIT |
| lynote-ai / dsh-humanizer | 9314b95d0b1ba663331f47f0a8ea006b6dc5f509 | BSD-3-Clause |
| ALTERSSSS / dsh-bili-whale | 0.4.7 | MIT |
| y258dd / dsh-hormone | 0.4.0 / 736c74b6b5cb685bce2a9891dae24451b38ab0ca | MIT |
| xingyanghaifu / dsh-novel-master | 2.27.0 | MIT |

`native/protocol/` 的 chat、cq、connection、errors 辅助来自 OneBot 上述版本。其余服务重新围绕同一原生数据库和权限来源组织。自然表达层只参考 humanizer 的正向表达原则与分类，不执行旧分类器，不在原文上批量替换句子。

Node/npm 依赖各自保留许可证。代码包不包含 Node/Python 可执行文件、FFmpeg、NapCat、ASR 权重或用户资料。

`native/hormone.mjs` 的四状态与耦合机制改编自 [y258dd/dsh-hormone](https://github.com/y258dd/dsh-hormone/tree/736c74b6b5cb685bce2a9891dae24451b38ab0ca)。保留其MIT版权及许可，并增加原生存储、并发会话隔离、可信跨平台来源、统一心情表达和中断结算；不加载独立激素插件入口。

`native/reply-style.mjs` 的句界处理参考 [lynote-ai/dsh-humanizer](https://github.com/lynote-ai/dsh-humanizer/blob/9314b95d0b1ba663331f47f0a8ea006b6dc5f509/src/core/text.ts)，用于统计主人点赞过的同平台短回复。许可见 `legal/lynote-dsh-humanizer-LICENSE.txt`。

回复纠正、同楼观点接续、QQ 短等与收尾分别参考 [dsh-engram](https://github.com/skepsun/dsh-engram)、[dsh-spine](https://github.com/nanbengxian-cyber/dafeiyu-qq-bot/tree/main/plugins/dsh-spine) 与 [dsh-onebot-channel](https://github.com/danshuyue/dsh-onebot-channel)。这些行为使用欧鲸鲸原生的身份、来源和发送链路。

待续事项的状态判断与来源关联参考 [DSH-bot](https://github.com/icewindwillow/DSH-bot) 和 [AstrBot ContextAware](https://github.com/muyouzhi6/astrbot_plugin_context_aware)。欧鲸鲸按现有会话权限即时选取一条既有来源，用于接续当前话题。

`native/dialogue-style-study.mjs` 的对白筛选、采样和句长统计改编自 [dsh-novel-master 的作者风格分析](https://github.com/xingyanghaifu/dsh-novel-master/blob/main/src/author-persona.js)，许可见 `legal/dsh-novel-master-LICENSE.txt`。
