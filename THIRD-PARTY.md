# 第三方代码声明

本仓库包含以下第三方开源代码，按各自许可证使用。

---

## MiraiHub

- **来源**：https://github.com/xiaofan6ya/MiraiHub
- **许可证**：MIT License
- **Copyright (c) 2026 HanHan666666**
- **Copyright (c) 2026 Chris**

### 使用的部分

| 本仓库路径 | 上游路径 | 用途 |
|---|---|---|
| `src/marvis/local-uskey.mjs` | `admin/platform/marvis/core/uskey_local.py` | uskey 生成算法（AES-128-CBC + TEA 双反馈 + 自定义 base64） |

0.2.59 起插件内建纯 JS 出票实现，从上述 Python 版本逐函数移植；移植参考
[try2223/magpie-marvis-2api](https://github.com/try2223/magpie-marvis-2api)（MIT，0.3.0）的
`src/marvis/local-uskey.mjs`。

验证方式：同一组 `(qimei36, bus_info, dev18, rnd8, blob, head8, nowMs, anchorSec)` 下与
Python `uskey_local.mint_uskey()` 输出逐字节一致（504 字符）。

这些 JS 文件是**衍生作品**，同样适用 MiraiHub 的 MIT 许可。

### MIT 许可证全文

```
MIT License

Copyright (c) 2026 HanHan666666
Copyright (c) 2026 Chris

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## magpie-marvis（原始插件）

- **来源**：https://github.com/MYCF711/magpie-marvis
- **许可证**：MIT License

本仓库是它的修复分支，保留了原始版权声明与许可证（见 `LICENSE`）。
