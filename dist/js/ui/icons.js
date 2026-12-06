// パネルの絵の画風と、Gemini で作ったアイコンの引き当て
import { GENERATED_ICONS } from "../../icon-images.js";

const ICON_STYLE_KEY = "icon_style";
const ICON_STYLE_DEFAULT = "simple";
// 選べる画風（以前あったヒーロー・ヒーロー2 は版権の心配があるので外した。選んでいた人は標準に戻す）
const ICON_STYLES = [ICON_STYLE_DEFAULT, "cute"];

export function resolveIconPath(iconPath) {
    if (!iconPath || !iconPath.endsWith(".png")) return iconPath;
    // menu系は -cute 素材が未配置のため通常素材を使う
    if (iconStyle === "cute") {
        if (iconPath.startsWith("media/menu-")) return iconPath;
        return iconPath.replace(".png", "-cute.png");
    }
    return iconPath;
}

const savedIconStyle = localStorage.getItem(ICON_STYLE_KEY);
export let iconStyle = ICON_STYLES.includes(savedIconStyle) ? savedIconStyle : ICON_STYLE_DEFAULT;

export function saveIconStyle(style) {
    iconStyle = style;
    localStorage.setItem(ICON_STYLE_KEY, style);
}

// 絵のない項目と、標準の画風でピクトグラムになる項目は、Gemini で作ったアイコン（scripts/gen_icon_sheets.mjs）があればそれを使う。
// ほかの画風には専用の素材があるので、icon のある項目はそちらを優先する
export function getGeneratedIcon(id, icon = "") {
    if (icon && iconStyle !== ICON_STYLE_DEFAULT) return "";
    return id && Object.hasOwn(GENERATED_ICONS, id) ? GENERATED_ICONS[id] : "";
}
