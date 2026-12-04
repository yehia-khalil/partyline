/**
 * Guards against SQL injection by reading the source: every value must reach SQL as a `?` parameter.
 * SQL text may be built only from the fixed fragments allowed below, never from a value, whether
 * through a template literal's ${…} or by joining strings with +.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = new URL("../src/", import.meta.url).pathname;
// Where SQL is written. The web page (src/web) runs in the browser and has none.
const FOLDERS = ["core", "node", "cloudflare"];

/** The only ${…} allowed inside SQL: constants of fixed SQL, and a choice between two fixed strings. */
const ALLOWED = new Set(["LAST_ACTIVITY", "TASK_COLUMNS", `includeConfirmed ? "" : "AND status != 'confirmed'"`]);

const SQL = /\b(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|PRAGMA|WHERE|FROM)\b/;

/**
 * The string literals of a source file, in order: quoted strings with `joined` set when a + sits
 * right before or after them, and template literals (nested ones too) with their ${…} expressions.
 * Skips comments. Enough of a tokenizer for this codebase, which a test below checks.
 */
export function literals(source) {
	const found = [];
	let i = 0;

	function skipComment() {
		if (source.startsWith("//", i)) {
			i = source.indexOf("\n", i);
			i = i === -1 ? source.length : i;
			return true;
		}
		if (source.startsWith("/*", i)) {
			i = source.indexOf("*/", i + 2) + 2;
			return true;
		}
		return false;
	}

	function quoted(quote) {
		const start = i++;
		while (source[i] !== quote) {
			i += source[i] === "\\" ? 2 : 1;
		}
		i++;
		const before = source.slice(0, start).trimEnd().at(-1);
		const after = source.slice(i).trimStart()[0];
		found.push({ kind: "string", text: source.slice(start + 1, i - 1), joined: before === "+" || after === "+" });
	}

	/** Reads code until the } that closes a ${, returning the expression's text. */
	function expression() {
		const start = i;
		let depth = 0;
		while (i < source.length) {
			if (skipComment()) continue;
			const c = source[i];
			if (c === '"' || c === "'") {
				quoted(c);
			} else if (c === "`") {
				template();
			} else if (c === "{") {
				depth++;
				i++;
			} else if (c === "}") {
				if (depth === 0) {
					return source.slice(start, i++);
				}
				depth--;
				i++;
			} else {
				i++;
			}
		}
		throw new Error("unclosed ${");
	}

	function template() {
		i++;
		const entry = { kind: "template", text: "", expressions: [] };
		found.push(entry);
		while (source[i] !== "`") {
			if (source[i] === "\\") {
				entry.text += source.slice(i, i + 2);
				i += 2;
			} else if (source.startsWith("${", i)) {
				i += 2;
				entry.expressions.push(expression().trim());
			} else {
				entry.text += source[i++];
			}
		}
		i++;
	}

	while (i < source.length) {
		if (skipComment()) continue;
		const c = source[i];
		if (c === '"' || c === "'") {
			quoted(c);
		} else if (c === "`") {
			template();
		} else {
			i++;
		}
	}

	return found;
}

/** What is wrong with a file's SQL, one line per problem. */
export function unsafeSql(source) {
	const problems = [];
	for (const literal of literals(source)) {
		if (!SQL.test(literal.text)) {
			continue;
		}
		if (literal.kind === "string" && literal.joined) {
			problems.push(`SQL joined with +: "${literal.text.slice(0, 60)}"`);
		}
		for (const expression of literal.expressions ?? []) {
			if (!ALLOWED.has(expression)) {
				problems.push(`\${${expression}} in SQL: \`${literal.text.trim().slice(0, 60)}\``);
			}
		}
	}

	return problems;
}

function sourceFiles() {
	return FOLDERS.flatMap((folder) =>
		readdirSync(join(ROOT, folder))
			.filter((name) => name.endsWith(".ts"))
			.map((name) => join(ROOT, folder, name)),
	);
}

test("no SQL is built from a value: values go in as ? parameters", () => {
	const problems = sourceFiles().flatMap((file) =>
		unsafeSql(readFileSync(file, "utf8")).map((problem) => `${file.slice(ROOT.length)}: ${problem}`),
	);
	assert.deepEqual(problems, []);
});

test("the SQL check reads this codebase's SQL, and catches values put into it", () => {
	// The scan sees the SQL it should, so a tokenizer gone wrong can't pass by finding nothing.
	const all = sourceFiles().flatMap((file) => literals(readFileSync(file, "utf8")));
	const sql = all.filter((literal) => SQL.test(literal.text));
	assert.ok(sql.length >= 40, `found only ${sql.length} SQL literals`);
	const used = new Set(sql.flatMap((literal) => literal.expressions ?? []));
	assert.deepEqual(
		[...ALLOWED].filter((expression) => !used.has(expression)),
		[],
	);

	assert.deepEqual(unsafeSql("db.all(`SELECT * FROM rooms WHERE room = ?`, room);"), []);
	assert.equal(unsafeSql("db.all(`SELECT * FROM rooms WHERE room = '${room}'`);").length, 1);
	assert.equal(unsafeSql('db.all("DELETE FROM rooms WHERE room = \'" + room + "\'");').length, 1);
	assert.equal(unsafeSql("db.all(`SELECT ${TASK_COLUMNS} FROM t WHERE x = ${`${id}`}`);").length, 1);
	// A comment or an error message is not SQL that runs, and a nested template is still read.
	assert.deepEqual(unsafeSql("// SELECT ${x}\nthrow new Error(`Task #${n} is ${`${s}`}`);"), []);
});
