# Obsidian 图文混排

在 Obsidian 桌面版的实时预览和阅读视图中，让正文沿着图片换行，或把多张图片等高排成一行。排版随图片链接保存在 Markdown 笔记里。

![三张不同宽度的图片等高并排](多图并排效果.png)

## 安装

需要 Obsidian 桌面版 1.15.0 或更新版本。

1. 在你的仓库下创建 `.obsidian/plugins/image-text-wrap/`。
2. 将此仓库中的 `main.js`、`manifest.json` 和 `styles.css` 复制到该目录。
3. 在 Obsidian 的「设置 → 第三方插件」里启用「图文混排」。如果列表尚未出现该插件，重启 Obsidian。

## 使用

- **插入图片**。在编辑模式把光标放到正文前，点击左侧插图按钮。选一张时可以设置靠左、靠右或独占一行，并调整宽度。选多张时可以预览并排效果并一起插入。
- **调整已有图片**。在实时预览中右键图片，选择「设置图片排版」。
- **让已有图片并排**。在同一行的相邻图片上右键，选择「将相邻图片并排」。也可以选中多行里的相邻图片链接，从命令面板运行「将选中的图片并排」。

[查看正文环绕效果](排版效果.png)

示例照片由 ChubbyWimbus 拍摄，已进入公有领域。[Wikimedia Commons](https://commons.wikimedia.org/wiki/File:Daigo-ji_in_autumn,_Kyoto.jpg)
