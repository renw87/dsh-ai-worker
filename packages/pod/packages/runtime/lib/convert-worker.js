import { Ln as setLanguage, Mn as addEnglish, Rn as t } from "./src-Br7r2yNW.js";
import { n as ConvertError, t as RUNTIME_EN } from "./en-JoKvi4RO.js";
import { dirname, join } from "node:path";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { parentPort, workerData } from "node:worker_threads";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname as dirname$1, join as join$1 } from "node:path/posix";
import { inflateRawSync } from "node:zlib";
// src/convert/markdown.ts
/** 转出来的文字版统一写成 Markdown：Pod 的预览能显示标题和表格，bot 读起来也清楚。 */
/** 单元格里的竖线换成全角、换行换成空格：Pod 的 Markdown 和 bot 都按竖线分列。 */
function cell(text) {
	return text.replace(/\|/g, "｜").replace(/\s*\n\s*/g, " ").trim();
}
/** Markdown 表格：第一行当表头，列数按最宽的一行补齐。 */
function table(rows) {
	const width = rows.reduce((widest, row) => Math.max(widest, row.length), 1);
	const line = (row) => `| ${Array.from({ length: width }, (_, index) => cell(row[index] ?? "")).join(" | ")} |`;
	const [head, ...body] = rows;
	return [
		line(head ?? []),
		`|${" --- |".repeat(width)}`,
		...body.map(line)
	].join("\n");
}
/** 文字版的开头：标题写原文件名，下面一句说明是怎么来的、丢了什么。 */
function textDocument(fileName, note, body) {
	const content = body.trim();
	return `# ${t("{fileName}（文字版）", { fileName })}\n\n> ${note}\n\n${content === "" ? t("（没有读到文字）") : content}\n`;
}
/** 不算空白的字数，用来告诉 bot 文字版有多长。 */
function countChars(text) {
	let count = 0;
	for (let index = 0; index < text.length; index += 1) {
		const code = text.charCodeAt(index);
		if (code > 32 && code !== 160 && code !== 12288) count += 1;
	}
	return count;
}
// src/convert/xml.ts
const TOKEN = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE[^>]*>|<(\/?)([^\s/>]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/g;
const NAMED = {
	lt: "<",
	gt: ">",
	amp: "&",
	quot: "\"",
	apos: "'"
};
function localName(name) {
	const colon = name.indexOf(":");
	return colon === -1 ? name : name.slice(colon + 1);
}
function codePoint(code, whole) {
	return Number.isInteger(code) && code > 0 && code <= 1114111 ? String.fromCodePoint(code) : whole;
}
function decode(text) {
	if (!text.includes("&")) return text;
	return text.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (whole, body) => {
		if (body.startsWith("#x")) return codePoint(Number.parseInt(body.slice(2), 16), whole);
		if (body.startsWith("#")) return codePoint(Number.parseInt(body.slice(1), 10), whole);
		return NAMED[body] ?? whole;
	});
}
/** 每个属性名只编译一次正则：表格里每个单元格都要取好几个属性。 */
const patterns = /* @__PURE__ */ new Map();
/** 按本地名取属性（w:val 和 val 都算 val）。 */
function attr(attrs, name) {
	const known = patterns.get(name);
	const pattern = known ?? new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
	if (known === void 0) patterns.set(name, pattern);
	const match = pattern.exec(attrs);
	return match === null ? void 0 : decode(match[1] ?? match[2] ?? "");
}
/** 部件引用的编号（r:id）：一定带前缀，和同一个标签上不带前缀的 id 区分开。 */
function relationId(attrs) {
	const match = /(?:^|\s)[\w.-]+:id\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attrs);
	return match === null ? void 0 : decode(match[1] ?? match[2] ?? "");
}
function walkXml(xml, visitor) {
	let skipping = 0;
	for (const match of xml.matchAll(TOKEN)) {
		const tag = match[3];
		if (tag !== void 0) {
			const closing = match[2] === "/";
			const empty = match[5] === "/";
			if (skipping > 0) {
				if (closing) skipping -= 1;
				else if (!empty) skipping += 1;
				continue;
			}
			const name = localName(tag);
			if (closing) {
				visitor.close?.(name);
				continue;
			}
			if (name === "Fallback") {
				if (!empty) skipping = 1;
				continue;
			}
			visitor.open?.(name, match[4] ?? "");
			if (empty) visitor.close?.(name);
			continue;
		}
		if (skipping > 0 || visitor.text === void 0) continue;
		const cdata = match[1];
		if (cdata !== void 0) visitor.text(cdata);
		else if (match[6] !== void 0) visitor.text(decode(match[6]));
	}
}
// src/convert/opc.ts
function relsPath(part) {
	const dir = dirname$1(part);
	const file = part.slice(dir === "." ? 0 : dir.length + 1);
	return dir === "." ? `_rels/${file}.rels` : `${dir}/_rels/${file}.rels`;
}
/** 读一个部件的引用表；外部链接（网址）不算。 */
function relationships(zip, part) {
	const xml = zip.text(relsPath(part));
	const found = /* @__PURE__ */ new Map();
	if (xml === void 0) return found;
	walkXml(xml, { open: (name, attrs) => {
		if (name !== "Relationship" || attr(attrs, "TargetMode") === "External") return;
		const id = attr(attrs, "Id");
		const target = attr(attrs, "Target");
		if (id === void 0 || target === void 0) return;
		const resolved = target.startsWith("/") ? target.slice(1) : join$1(dirname$1(part) === "." ? "" : dirname$1(part), target);
		found.set(id, {
			target: resolved,
			type: attr(attrs, "Type") ?? ""
		});
	} });
	return found;
}
/** 包的主部件（document.xml、workbook.xml、presentation.xml），找不到就用常见位置。 */
function mainPart(zip, fallback) {
	for (const relation of relationships(zip, "").values()) if (relation.type.endsWith("/officeDocument")) return relation.target;
	return fallback;
}
/** 按类型找第一个引用，比如幻灯片对应的备注页。 */
function relatedOfType(relations, suffix) {
	for (const relation of relations.values()) if (relation.type.endsWith(suffix)) return relation.target;
}
// src/convert/docx.ts
/** 段落样式 → 标题级别。中文版 Word 的样式编号常是 “1”“2”，所以按样式名（heading 1、标题 1）和大纲级别认。 */
function headingLevels(xml) {
	const styles = /* @__PURE__ */ new Map();
	let current;
	if (xml !== void 0) walkXml(xml, {
		open: (name, attrs) => {
			if (name === "style") {
				current = attr(attrs, "type") === "paragraph" ? {
					id: attr(attrs, "styleId") ?? "",
					level: void 0,
					basedOn: void 0
				} : void 0;
				return;
			}
			if (current === void 0) return;
			if (name === "name") {
				const label = attr(attrs, "val") ?? "";
				const heading = /^(?:heading|标题)\s*(\d)$/i.exec(label);
				if (heading !== null) current.level = Number(heading[1]);
				else if (/^(?:title|标题)$/i.test(label)) current.level = 1;
			} else if (name === "outlineLvl" && current.level === void 0) {
				const outline = Number(attr(attrs, "val"));
				if (outline >= 0 && outline < 9) current.level = outline + 1;
			} else if (name === "basedOn") current.basedOn = attr(attrs, "val");
		},
		close: (name) => {
			if (name !== "style" || current === void 0) return;
			styles.set(current.id, {
				level: current.level,
				basedOn: current.basedOn
			});
			current = void 0;
		}
	});
	const levels = /* @__PURE__ */ new Map();
	for (const id of styles.keys()) {
		let style = styles.get(id);
		for (let hops = 0; style !== void 0 && style.level === void 0 && style.basedOn !== void 0 && hops < 10; hops += 1) style = styles.get(style.basedOn);
		if (style?.level !== void 0) levels.set(id, style.level);
	}
	return levels;
}
const LIST_ITEM = /^\s*- /;
/** 连着的列表项挨在一起，其余块之间空一行。 */
function joinBlocks(blocks) {
	return blocks.reduce((joined, block, index) => {
		if (index === 0) return block;
		const previous = blocks[index - 1] ?? "";
		return `${joined}${LIST_ITEM.test(previous) && LIST_ITEM.test(block) ? "\n" : "\n\n"}${block}`;
	}, "");
}
/** Word（.docx）：正文段落、标题、列表和表格；文本框里的字也算。图片只留一个 [图片] 记号。 */
function extractDocx(zip) {
	const part = mainPart(zip, "word/document.xml");
	const xml = zip.text(part);
	if (xml === void 0) throw new Error(t("找不到 Word 的正文"));
	const levels = headingLevels(zip.text(relatedOfType(relationships(zip, part), "/styles") ?? "word/styles.xml"));
	const blocks = [];
	const paragraphs = [];
	let draft;
	let tableDepth = 0;
	let tables = 0;
	let pictures = 0;
	let runDepth = 0;
	let inText = false;
	const emit = (text) => {
		if (draft?.cell !== void 0) draft.cell.push(text);
		else blocks.push(text);
	};
	const render = (paragraph) => {
		const text = paragraph.texts.join("").replace(/[ \t]+$/gm, "").trim();
		if (text === "") return void 0;
		if (draft?.cell !== void 0) return text;
		const level = paragraph.outline !== void 0 && paragraph.outline < 9 ? paragraph.outline + 1 : paragraph.style === void 0 ? void 0 : levels.get(paragraph.style);
		if (level !== void 0) return `${"#".repeat(Math.min(6, level + 1))} ${text.replace(/\s+/g, " ")}`;
		return paragraph.list ? `${"  ".repeat(Math.min(paragraph.level, 8))}- ${text}` : text;
	};
	walkXml(xml, {
		open: (name, attrs) => {
			const paragraph = paragraphs.at(-1);
			switch (name) {
				case "p":
					paragraphs.push({
						texts: [],
						style: void 0,
						outline: void 0,
						list: false,
						level: 0
					});
					break;
				case "pStyle":
					if (paragraph !== void 0) paragraph.style = attr(attrs, "val");
					break;
				case "outlineLvl":
					if (paragraph !== void 0) paragraph.outline = Number(attr(attrs, "val"));
					break;
				case "numPr":
					if (paragraph !== void 0) paragraph.list = true;
					break;
				case "ilvl":
					if (paragraph !== void 0) paragraph.level = Number(attr(attrs, "val") ?? 0) || 0;
					break;
				case "r":
					runDepth += 1;
					break;
				case "t":
					inText = true;
					break;
				case "tab":
					if (runDepth > 0) paragraph?.texts.push("	");
					break;
				case "br":
				case "cr":
					if (runDepth > 0) paragraph?.texts.push("\n");
					break;
				case "noBreakHyphen":
					if (runDepth > 0) paragraph?.texts.push("-");
					break;
				case "pic":
				case "imagedata":
					pictures += 1;
					paragraph?.texts.push(t("[图片]"));
					break;
				case "tbl":
					tableDepth += 1;
					if (tableDepth === 1) {
						draft = {
							rows: [],
							row: void 0,
							cell: void 0
						};
						tables += 1;
					}
					break;
				case "tr":
					if (tableDepth === 1 && draft !== void 0) draft.row = [];
					break;
				case "tc": if (tableDepth === 1 && draft !== void 0) draft.cell = [];
			}
		},
		close: (name) => {
			switch (name) {
				case "t":
					inText = false;
					break;
				case "r":
					runDepth = Math.max(0, runDepth - 1);
					break;
				case "p": {
					const paragraph = paragraphs.pop();
					const text = paragraph === void 0 ? void 0 : render(paragraph);
					if (text !== void 0) emit(text);
					break;
				}
				case "tc":
					if (tableDepth === 1 && draft?.cell !== void 0) {
						draft.row?.push(draft.cell.join(" "));
						draft.cell = void 0;
					}
					break;
				case "tr":
					if (tableDepth === 1 && draft?.row !== void 0) {
						draft.rows.push(draft.row);
						draft.row = void 0;
					}
					break;
				case "tbl":
					if (tableDepth === 1 && draft !== void 0 && draft.rows.length > 0) blocks.push(table(draft.rows));
					if (tableDepth === 1) draft = void 0;
					tableDepth = Math.max(0, tableDepth - 1);
			}
		},
		text: (value) => {
			if (inText) paragraphs.at(-1)?.texts.push(value);
		}
	});
	const parts = [tables > 0 ? t("{tables} 个表格", { tables }) : "", pictures > 0 ? t("{pictures} 张图片", { pictures }) : ""].filter((item) => item !== "");
	return {
		body: joinBlocks(blocks),
		note: t("由 dsh-bot 从 Word 文档自动转出；图片、批注、页眉页脚和排版没有保留。"),
		summary: parts.length === 0 ? "" : t("含 {parts}", { parts: parts.join(t("、")) })
	};
}
// src/convert/native.ts
const run = promisify(execFile);
/** 外部程序最多跑两分钟。 */
const TIMEOUT = 12e4;
/**
* 用 macOS 自带的 PDFKit 逐页取文字（JXA 脚本，路径从参数传进去，不拼进脚本）。
* 结果写成 JSON 文件，避免大段中文经过标准输出时出编码问题。
*/
const PDF_SCRIPT = `function run(argv) {
  ObjC.import('PDFKit')
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]))
  if (doc.isNil()) return 'broken'
  if (doc.isLocked) return 'locked'
  const pages = []
  for (let index = 0; index < doc.pageCount; index += 1) {
    const text = doc.pageAtIndex(index).string
    pages.push(text.isNil() ? '' : text.js)
  }
  $(JSON.stringify(pages)).writeToFileAtomicallyEncodingError(argv[1], true, $.NSUTF8StringEncoding, null)
  return 'ok'
}`;
function requireMac(what) {
	if (process.platform !== "darwin") throw new ConvertError(t("只有 macOS 上能自动转{what}", { what }));
}
async function withTempDir(work) {
	const dir = await mkdtemp(join(tmpdir(), "pod-convert-"));
	try {
		return await work(dir);
	} finally {
		await rm(dir, {
			recursive: true,
			force: true
		});
	}
}
function cleanText(text) {
	return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
}
function failure(error, what) {
	const killed = typeof error === "object" && error !== null && "killed" in error && error.killed === true;
	return new ConvertError(killed ? t("{what}超过两分钟还没转完", { what }) : t("{what}转换失败，文件可能已经损坏", { what }));
}
/** PDF：每页一节。几乎没有文字时提醒可能是扫描件。 */
async function extractPdf(path) {
	requireMac(" PDF");
	return withTempDir(async (dir) => {
		const output = join(dir, "pages.json");
		const status = await run("osascript", [
			"-l",
			"JavaScript",
			"-e",
			PDF_SCRIPT,
			path,
			output
		], { timeout: TIMEOUT }).then((result) => result.stdout.trim(), (error) => {
			throw failure(error, "PDF ");
		});
		if (status === "locked") throw new ConvertError(t("PDF 有密码"));
		if (status !== "ok") throw new ConvertError(t("PDF 打不开，可能已经损坏"));
		const parsed = JSON.parse(await readFile(output, "utf8"));
		const pages = Array.isArray(parsed) ? parsed.map((page) => typeof page === "string" ? cleanText(page) : "") : [];
		const chars = countChars(pages.join(""));
		const scanned = pages.length > 0 && chars < pages.length * 20;
		return {
			body: pages.map((page, index) => t("## 第 {index} 页\n\n{value}", {
				index: index + 1,
				value: page === "" ? t("（这页没有文字）") : page
			})).join("\n\n"),
			note: t("由 dsh-bot 用 macOS 自带的 PDFKit 从 PDF 抽出文字；图片和排版没有保留，表格会变成一行行的文字。"),
			summary: t("共 {length} 页", { length: pages.length }),
			...scanned ? { warning: t("这份 PDF 几乎没有文字层，可能是扫描件或图片，文字版里基本没有正文。") } : {}
		};
	});
}
/** 老版 Word（.doc）、RTF、ODT：交给 macOS 自带的 textutil。 */
async function extractWithTextutil(path) {
	requireMac(t("这种格式"));
	return withTempDir(async (dir) => {
		const output = join(dir, "text.txt");
		await run("textutil", [
			"-convert",
			"txt",
			"-encoding",
			"UTF-8",
			"-output",
			output,
			path
		], { timeout: TIMEOUT }).catch((error) => {
			throw failure(error, "");
		});
		return {
			body: cleanText(await readFile(output, "utf8")),
			note: t("由 dsh-bot 用 macOS 自带的 textutil 转出；图片和排版没有保留。"),
			summary: ""
		};
	});
}
// src/convert/pptx.ts
const TITLES = /* @__PURE__ */ new Set(["title", "ctrTitle"]);
/** 页码、日期、页脚每页都一样，不写进文字版。 */
const SKIPPED = /* @__PURE__ */ new Set([
	"sldNum",
	"dt",
	"ftr",
	"hdr",
	"sldImg"
]);
/** 一页幻灯片（或备注页）里的文字框和表格，按出现的顺序。 */
function readSlide(xml) {
	const items = [];
	const shapes = [];
	let draft;
	let paragraph;
	let inText = false;
	let pictures = 0;
	let charts = 0;
	let hidden = false;
	walkXml(xml, {
		open: (name, attrs) => {
			switch (name) {
				case "sld":
					hidden = attr(attrs, "show") === "0";
					break;
				case "sp":
					shapes.push({
						placeholder: void 0,
						lines: []
					});
					break;
				case "ph": {
					const shape = shapes.at(-1);
					if (shape !== void 0) shape.placeholder = attr(attrs, "type") ?? "body";
					break;
				}
				case "p":
					paragraph = {
						texts: [],
						level: 0
					};
					break;
				case "pPr":
					if (paragraph !== void 0) paragraph.level = Number(attr(attrs, "lvl") ?? 0) || 0;
					break;
				case "t":
					inText = true;
					break;
				case "br":
					paragraph?.texts.push("\n");
					break;
				case "pic":
					pictures += 1;
					break;
				case "chart":
					charts += 1;
					break;
				case "tbl":
					draft = {
						rows: [],
						row: void 0,
						cell: void 0
					};
					break;
				case "tr":
					if (draft !== void 0) draft.row = [];
					break;
				case "tc": if (draft !== void 0) draft.cell = [];
			}
		},
		close: (name) => {
			switch (name) {
				case "t":
					inText = false;
					break;
				case "p": {
					const text = paragraph?.texts.join("").trim() ?? "";
					if (text !== "" && paragraph !== void 0) {
						if (draft?.cell !== void 0) draft.cell.push(text);
						else shapes.at(-1)?.lines.push({
							text,
							level: paragraph.level
						});
					}
					paragraph = void 0;
					break;
				}
				case "sp": {
					const shape = shapes.pop();
					if (shape !== void 0 && shape.lines.length > 0) items.push({
						kind: "shape",
						placeholder: shape.placeholder,
						lines: shape.lines
					});
					break;
				}
				case "tc":
					if (draft?.cell !== void 0) {
						draft.row?.push(draft.cell.join(" "));
						draft.cell = void 0;
					}
					break;
				case "tr":
					if (draft?.row !== void 0) {
						draft.rows.push(draft.row);
						draft.row = void 0;
					}
					break;
				case "tbl":
					if (draft !== void 0 && draft.rows.length > 0) items.push({
						kind: "table",
						markdown: table(draft.rows)
					});
					draft = void 0;
			}
		},
		text: (value) => {
			if (inText) paragraph?.texts.push(value);
		}
	});
	return {
		items,
		pictures,
		charts,
		hidden
	};
}
function shapeText(item) {
	if (item.kind === "table") return item.markdown;
	return item.lines.map((line) => `${"  ".repeat(Math.min(line.level, 8))}- ${line.text.replace(/\n+/g, " ")}`).join("\n");
}
function notesOf(zip, slidePart) {
	const notesPart = relatedOfType(relationships(zip, slidePart), "/notesSlide");
	const xml = notesPart === void 0 ? void 0 : zip.text(notesPart);
	if (xml === void 0) return "";
	const lines = readSlide(xml).items.flatMap((item) => item.kind === "shape" && item.placeholder === "body" ? item.lines.map((line) => line.text) : []);
	return lines.length === 0 ? "" : lines.map((line, index) => `> ${index === 0 ? t("备注：") : ""}${line}`).join("\n");
}
function renderSlide(slide, number, notes) {
	const title = slide.items.flatMap((item) => item.kind === "shape" && item.placeholder !== void 0 && TITLES.has(item.placeholder) ? item.lines.map((line) => line.text) : []).join(" ").replace(/\s+/g, " ");
	const body = slide.items.filter((item) => item.kind === "table" || item.placeholder === void 0 || !TITLES.has(item.placeholder) && !SKIPPED.has(item.placeholder)).map(shapeText);
	const visuals = [slide.pictures > 0 ? t("{pictures} 张图片", { pictures: slide.pictures }) : "", slide.charts > 0 ? t("{charts} 个图表", { charts: slide.charts }) : ""].filter((item) => item !== "");
	return [
		t("## 第 {number} 页{value}{value2}", {
			number,
			value: title === "" ? "" : t("：{title}", { title }),
			value2: slide.hidden ? t("（隐藏）") : ""
		}),
		...body.length === 0 && visuals.length === 0 ? [t("（这页没有文字）")] : body,
		...visuals.length === 0 ? [] : [t("（这页还有 {visuals}，文字版里没有）", { visuals: visuals.join(t("、")) })],
		...notes === "" ? [] : [notes]
	].join("\n\n");
}
/** PPT（.pptx）：按放映顺序，每页的标题、文字、表格和备注。 */
function extractPptx(zip) {
	const part = mainPart(zip, "ppt/presentation.xml");
	const xml = zip.text(part);
	if (xml === void 0) throw new ConvertError(t("找不到 PPT 的幻灯片列表"));
	const relations = relationships(zip, part);
	const slideParts = [];
	walkXml(xml, { open: (name, attrs) => {
		if (name !== "sldId") return;
		const target = relations.get(relationId(attrs) ?? "")?.target;
		if (target !== void 0) slideParts.push(target);
	} });
	const slides = slideParts.map((slidePart, index) => {
		const slideXml = zip.text(slidePart);
		return slideXml === void 0 ? t("## 第 {index} 页\n\n（读不到这一页）", { index: index + 1 }) : renderSlide(readSlide(slideXml), index + 1, notesOf(zip, slidePart));
	});
	return {
		body: slides.join("\n\n"),
		note: t("由 dsh-bot 从 PPT 自动转出；按放映顺序写出每页的标题、文字、表格和备注，图片、图表和动画没有保留。"),
		summary: t("共 {length} 页", { length: slides.length })
	};
}
// src/convert/cells.ts
/** 内置的日期时间格式编号；27–36、50–58 是中文、日文版 Excel 的日期格式（如 yyyy年m月d日）。 */
const DATE_FORMAT_IDS = /* @__PURE__ */ new Set([
	14,
	15,
	16,
	17,
	18,
	19,
	20,
	21,
	22,
	27,
	28,
	29,
	30,
	31,
	32,
	33,
	34,
	35,
	36,
	45,
	46,
	47,
	50,
	51,
	52,
	53,
	54,
	55,
	56,
	57,
	58
]);
const DAY = 864e5;
/** 自定义格式里去掉引号里的字、转义字符和 [颜色]、[$-804] 这类方括号，剩下有年月日时分秒就是日期。 */
function isDateCode(code) {
	const cleaned = code.replace(/"[^"]*"/g, "").replace(/\\./g, "").replace(/\[[^\]]*\]/g, "");
	return /[ymdhs]/i.test(cleaned);
}
/** styles.xml 里每种单元格样式是不是日期：单元格的 s 属性是这里的下标。 */
function dateStyles(xml) {
	const flags = [];
	if (xml === void 0) return flags;
	const custom = /* @__PURE__ */ new Map();
	let inCellFormats = false;
	walkXml(xml, {
		open: (name, attrs) => {
			if (name === "numFmt") custom.set(Number(attr(attrs, "numFmtId")), attr(attrs, "formatCode") ?? "");
			else if (name === "cellXfs") inCellFormats = true;
			else if (name === "xf" && inCellFormats) {
				const id = Number(attr(attrs, "numFmtId") ?? 0);
				const code = custom.get(id);
				flags.push(code === void 0 ? DATE_FORMAT_IDS.has(id) : isDateCode(code));
			}
		},
		close: (name) => {
			if (name === "cellXfs") inCellFormats = false;
		}
	});
	return flags;
}
/** Excel 用 _x000D_ 这种写法存控制字符。 */
function unescapeExcel(text) {
	return text.includes("_x") ? text.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16))) : text;
}
/** 数字按 Excel 的 15 位有效数字显示，免得出现 0.30000000000000004。 */
function formatNumber(raw) {
	const value = Number(raw);
	if (raw.trim() === "" || !Number.isFinite(value)) return raw;
	return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(15)));
}
function pad(value) {
	return String(value).padStart(2, "0");
}
/**
* 日期序号转成 2024-03-15、2024-03-15 09:30 或 09:30:15。
* 1900 日期系统沿用 Excel 把 1900 年当闰年的老问题：60 号以后要减一天。
*/
function formatSerial(serial, date1904) {
	if (!Number.isFinite(serial) || serial < 0 || serial > 2958466) return void 0;
	const days = Math.floor(serial);
	const seconds = Math.round((serial - days) * 86400);
	const base = date1904 ? Date.UTC(1904, 0, 1) + days * DAY : Date.UTC(1899, 11, 31) + (days >= 60 ? days - 1 : days) * DAY;
	const moment = new Date(base + seconds * 1e3);
	if (Number.isNaN(moment.getTime())) return void 0;
	const date = `${moment.getUTCFullYear()}-${pad(moment.getUTCMonth() + 1)}-${pad(moment.getUTCDate())}`;
	const time = `${pad(moment.getUTCHours())}:${pad(moment.getUTCMinutes())}${moment.getUTCSeconds() === 0 ? "" : `:${pad(moment.getUTCSeconds())}`}`;
	if (serial < 1) return time;
	return seconds === 0 ? date : `${date} ${time}`;
}
/** 列号：A → 0，Z → 25，AA → 26。 */
function columnIndex(ref) {
	const letters = /^[A-Za-z]+/.exec(ref)?.[0];
	if (letters === void 0) return void 0;
	return [...letters.toUpperCase()].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}
// src/convert/xlsx.ts
function readWorkbook(zip, part) {
	const xml = zip.text(part);
	if (xml === void 0) throw new ConvertError(t("找不到 Excel 的工作表列表"));
	const relations = relationships(zip, part);
	const sheets = [];
	let date1904 = false;
	walkXml(xml, { open: (name, attrs) => {
		if (name === "workbookPr") date1904 = ["1", "true"].includes(attr(attrs, "date1904") ?? "");
		else if (name === "sheet") sheets.push({
			name: attr(attrs, "name") ?? `Sheet${sheets.length + 1}`,
			target: relations.get(relationId(attrs) ?? "")?.target,
			hidden: (attr(attrs, "state") ?? "visible") !== "visible"
		});
	} });
	return {
		sheets,
		date1904
	};
}
/** 共享字符串表：单元格里 t="s" 的值是这里的下标。注音（rPh）不要。 */
function sharedStrings(xml) {
	const strings = [];
	if (xml === void 0) return strings;
	let parts;
	let phonetic = 0;
	let inText = false;
	walkXml(xml, {
		open: (name) => {
			if (name === "si") parts = [];
			else if (name === "rPh") phonetic += 1;
			else if (name === "t") inText = true;
		},
		close: (name) => {
			if (name === "si") {
				strings.push(unescapeExcel(parts?.join("") ?? ""));
				parts = void 0;
			} else if (name === "rPh") phonetic = Math.max(0, phonetic - 1);
			else if (name === "t") inText = false;
		},
		text: (value) => {
			if (inText && phonetic === 0) parts?.push(value);
		}
	});
	return strings;
}
function display(cell, context) {
	switch (cell.type) {
		case "s": return context.strings[Number(cell.value)] ?? "";
		case "inlineStr": return unescapeExcel(cell.inline.join(""));
		case "str": return unescapeExcel(cell.value);
		case "b": return cell.value === "1" ? "TRUE" : cell.value === "0" ? "FALSE" : cell.value;
		case "e":
		case "d": return cell.value;
		default:
			if (cell.value.trim() === "") return cell.formula === "" ? "" : `=${cell.formula}`;
			return (context.dates[cell.style] === true ? formatSerial(Number(cell.value), context.date1904) : void 0) ?? formatNumber(cell.value);
	}
}
/** 一个工作表里有值的行；每行是（列号, 显示的值）。 */
function readRows(xml, context) {
	const rows = [];
	let cells = [];
	let cell;
	let column = -1;
	let field;
	let inInline = false;
	let phonetic = 0;
	walkXml(xml, {
		open: (name, attrs) => {
			switch (name) {
				case "row":
					cells = [];
					column = -1;
					break;
				case "c": {
					const ref = attr(attrs, "r");
					column = (ref === void 0 ? void 0 : columnIndex(ref)) ?? column + 1;
					cell = {
						column,
						type: attr(attrs, "t") ?? "n",
						style: Number(attr(attrs, "s") ?? 0),
						value: "",
						formula: "",
						inline: []
					};
					break;
				}
				case "v":
					field = "value";
					break;
				case "f":
					field = "formula";
					break;
				case "is":
					inInline = true;
					break;
				case "rPh":
					phonetic += 1;
					break;
				case "t": if (inInline) field = "inline";
			}
		},
		close: (name) => {
			switch (name) {
				case "v":
				case "f":
				case "t":
					field = void 0;
					break;
				case "is":
					inInline = false;
					break;
				case "rPh":
					phonetic = Math.max(0, phonetic - 1);
					break;
				case "c":
					if (cell !== void 0) {
						const shown = display(cell, context);
						if (shown.trim() !== "") cells.push([cell.column, shown]);
					}
					cell = void 0;
					break;
				case "row":
					if (cells.length > 0) rows.push(cells);
					cells = [];
			}
		},
		text: (value) => {
			if (cell === void 0 || field === void 0) return;
			if (field === "value") cell.value += value;
			else if (field === "formula") cell.formula += value;
			else if (phonetic === 0) cell.inline.push(value);
		}
	});
	return rows;
}
/** 去掉左边整列都空的部分，按列号排成表格。 */
function renderRows(rows) {
	let first = Number.POSITIVE_INFINITY;
	let last = -1;
	for (const row of rows) for (const [column] of row) {
		first = Math.min(first, column);
		last = Math.max(last, column);
	}
	const width = last - first + 1;
	return {
		text: table(rows.map((row) => {
			const byColumn = new Map(row);
			return Array.from({ length: width }, (_, index) => byColumn.get(first + index) ?? "");
		})),
		width
	};
}
/** Excel（.xlsx）：每个工作表一张 Markdown 表格，公式只留算好的值，日期按单元格格式转成年月日。 */
function extractXlsx(zip) {
	const part = mainPart(zip, "xl/workbook.xml");
	const workbook = readWorkbook(zip, part);
	const relations = relationships(zip, part);
	const context = {
		strings: sharedStrings(zip.text(relatedOfType(relations, "/sharedStrings") ?? "xl/sharedStrings.xml")),
		dates: dateStyles(zip.text(relatedOfType(relations, "/styles") ?? "xl/styles.xml")),
		date1904: workbook.date1904
	};
	return {
		body: workbook.sheets.map((sheet) => {
			const hidden = sheet.hidden ? t("，隐藏") : "";
			const xml = sheet.target === void 0 || sheet.target.includes("chartsheets/") ? void 0 : zip.text(sheet.target);
			if (xml === void 0) return t("## 工作表「{name}」\n\n（图表页或读不到的工作表，没有表格数据）", { name: sheet.name });
			const rows = readRows(xml, context);
			if (rows.length === 0) return t("## 工作表「{name}」（空{hidden}）", {
				name: sheet.name,
				hidden
			});
			const rendered = renderRows(rows);
			return t("## 工作表「{name}」（{length} 行 × {width} 列{hidden}）\n\n{text}", {
				name: sheet.name,
				length: rows.length,
				width: rendered.width,
				hidden,
				text: rendered.text
			});
		}).join("\n\n"),
		note: t("由 dsh-bot 从 Excel 表格自动转出；每个工作表一张表，第一行当表头，空行省掉了；公式只留算好的值，格式、图表和图片没有保留。"),
		summary: t("共 {length} 个工作表", { length: workbook.sheets.length })
	};
}
// src/convert/zip.ts
/** 解压后合计最多 512 MB：防止压缩炸弹把 dsh 的内存撑爆。 */
const MAX_TOTAL = 536870912;
const END_OF_DIRECTORY = 101010256;
const DIRECTORY_ENTRY = 33639248;
const LOCAL_HEADER = 67324752;
function findEnd(data) {
	const stop = Math.max(0, data.length - 22 - 65535);
	for (let index = data.length - 22; index >= stop; index -= 1) if (data.readUInt32LE(index) === END_OF_DIRECTORY) return index;
	throw new ConvertError(t("不是有效的 ZIP 文件"));
}
function readEntries(data) {
	const end = findEnd(data);
	const count = data.readUInt16LE(end + 10);
	const start = data.readUInt32LE(end + 16);
	if (count === 65535 || start === 4294967295) throw new ConvertError(t("不支持 ZIP64 格式的文件"));
	const entries = [];
	let cursor = start;
	for (let index = 0; index < count; index += 1) {
		if (cursor + 46 > data.length || data.readUInt32LE(cursor) !== DIRECTORY_ENTRY) throw new ConvertError(t("ZIP 目录损坏"));
		if ((data.readUInt16LE(cursor + 8) & 1) === 1) throw new ConvertError(t("文件有密码"));
		const nameLength = data.readUInt16LE(cursor + 28);
		const extraLength = data.readUInt16LE(cursor + 30);
		const commentLength = data.readUInt16LE(cursor + 32);
		entries.push({
			name: data.toString("utf8", cursor + 46, cursor + 46 + nameLength),
			method: data.readUInt16LE(cursor + 10),
			compressed: data.readUInt32LE(cursor + 20),
			offset: data.readUInt32LE(cursor + 42)
		});
		cursor += 46 + nameLength + extraLength + commentLength;
	}
	return entries;
}
function key(name) {
	return name.replace(/^\/+/, "").toLowerCase();
}
function openZip(data) {
	const entries = new Map(readEntries(data).map((entry) => [key(entry.name), entry]));
	let used = 0;
	const read = (entry) => {
		if (entry.offset + 30 > data.length || data.readUInt32LE(entry.offset) !== LOCAL_HEADER) throw new ConvertError(t("ZIP 条目损坏"));
		const start = entry.offset + 30 + data.readUInt16LE(entry.offset + 26) + data.readUInt16LE(entry.offset + 28);
		const raw = data.subarray(start, start + entry.compressed);
		if (entry.method === 0) return raw;
		if (entry.method !== 8) throw new ConvertError(t("不支持的压缩方式（{method}）", { method: entry.method }));
		try {
			return inflateRawSync(raw, { maxOutputLength: Math.max(1, MAX_TOTAL - used) });
		} catch (error) {
			throw error instanceof RangeError ? new ConvertError(t("文件解压后太大")) : error;
		}
	};
	return {
		names: [...entries.values()].map((entry) => entry.name),
		text: (name) => {
			const entry = entries.get(key(name));
			if (entry === void 0) return void 0;
			const content = read(entry);
			used += content.length;
			return content.toString("utf8");
		}
	};
}
// src/convert/extract.ts
/** 老版 Office 文件和加了密码的新版文件都是这种 OLE 容器，不是 ZIP。 */
const OLE_SIGNATURE = Buffer.from([
	208,
	207,
	17,
	224
]);
/** 按格式抽出文字。只在 worker 线程里调用：大表格要解析好几秒，不能卡住 dsh 的主线程。 */
async function extractDocument(path, format) {
	switch (format) {
		case "pdf": return extractPdf(path);
		case "textutil": return extractWithTextutil(path);
		case "old-excel": throw new ConvertError(t("老版的 Excel（.xls）转不了，用 Excel 或 WPS 另存为 .xlsx 再上传就行"));
		case "old-ppt": throw new ConvertError(t("老版的 PPT（.ppt）转不了，另存为 .pptx 再上传就行"));
		default: {
			const data = await readFile(path);
			if (data.subarray(0, 4).equals(OLE_SIGNATURE)) throw new ConvertError(t("文件加了密码，或者其实是老版格式，转不了"));
			const zip = openZip(data);
			if (format === "docx") return extractDocx(zip);
			return format === "xlsx" ? extractXlsx(zip) : extractPptx(zip);
		}
	}
}
// src/convert/worker.ts
/**
* 文字版转换的 worker 线程：每次转换起一个，转完把文字版写到 target，交回字数和概况就退出。
* 放在单独的线程里，转大表格、大 PDF 时 dsh web 照常响应。
*/
async function convert(job) {
	try {
		const extracted = await extractDocument(job.source, job.format);
		const note = extracted.warning === void 0 ? extracted.note : `${extracted.note}${extracted.warning}`;
		await mkdir(dirname(job.target), { recursive: true });
		await writeFile(job.target, textDocument(job.name, note, extracted.body));
		return {
			ok: true,
			chars: countChars(extracted.body),
			summary: extracted.summary,
			...extracted.warning === void 0 ? {} : { warning: extracted.warning }
		};
	} catch (error) {
		return {
			ok: false,
			reason: error instanceof ConvertError ? error.message : t("文件读不出来，可能已经损坏")
		};
	}
}
const job = workerData;
addEnglish(RUNTIME_EN);
setLanguage(job.language);
convert(job).then((reply) => parentPort?.postMessage(reply));
export {};
