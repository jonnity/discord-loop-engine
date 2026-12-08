import { realpathSync } from "node:fs";

const JSON_LIMIT = 1024 * 1024;
const COMMAND_LIMIT = 256 * 1024;
const DEPTH_LIMIT = 64;

type SignalReason =
	| "pkill"
	| "killall"
	| "xargs-kill"
	| "fuser-kill"
	| "tmux-kill"
	| "alternate-kill"
	| "wrapped-kill"
	| "stop-word"
	| "command-substitution"
	| "missing-target"
	| "zero-target"
	| "negative-target"
	| "unquoted-variable"
	| "multiple-targets"
	| "unlisted-option"
	| "unlisted-target";
type Failure = "input" | "syntax" | "limit" | "wrapper";
type SignalDecision =
	| { kind: "deny"; reason: SignalReason }
	| { kind: "allow-listed" | "unrelated" }
	| { kind: "indeterminate"; reason: Failure };

type Word = {
	kind: "word";
	raw: string;
	// 引用を外した字面。展開で変わる語の実行時の値は求めない。
	literal: string | undefined;
	quoted: boolean;
	substitution: boolean;
	start: number;
	stopWord?: boolean;
	processInput?: ReadInput;
};
type Token = Word | { kind: "operator" | "redirect" | "end"; raw: string; start: number };
type Origin = "shell" | "wrapper" | "xargs";
type ReadInput = (inspect: (text: string | undefined) => void) => void;
type HereDoc = {
	delimiter: string;
	quoted: boolean;
	stripTabs: boolean;
	consumers: ((text: string | undefined) => void)[];
};

class ParseFailure extends Error {
	reason: Failure;
	constructor(reason: Failure) {
		super(reason);
		this.reason = reason;
	}
}

class Findings {
	denial: { position: number; reason: SignalReason } | undefined;
	failure: Failure | undefined;
	listed = false;

	deny(position: number, reason: SignalReason) {
		if (!this.denial || position < this.denial.position) this.denial = { position, reason };
	}

	decision(): SignalDecision {
		if (this.denial) return { kind: "deny", reason: this.denial.reason };
		if (this.failure) return { kind: "indeterminate", reason: this.failure };
		return { kind: this.listed ? "allow-listed" : "unrelated" };
	}
}

const assignment = /^[a-zA-Z_][a-zA-Z_0-9]*\+?=/;
const identifier = /^[a-zA-Z_][a-zA-Z_0-9]*$/;
const compoundStarts = ["(", "{", "if", "while", "until", "for", "select", "case", "[["];
const operators = [";;&", ";;", ";&", "&&", "||", "|&", "&", "|", ";", "(", ")", "\n"];
const redirect = /(?:[0-9]+|\{[a-zA-Z_][a-zA-Z_0-9]*\})?(?:<<<|<<-|<<|<>|<&|>>|>\||>&|<|>)|&>>?/y;
const tmuxStopName =
	"killw|kill-(?:s|se|ser|serv|serve|server|ses|sess|sessi|sessio|session|w|wi|win|wind|windo|window)";
const tmuxStop = new RegExp(`^(?:${tmuxStopName})$`);
const stopArgument = new RegExp(`(?:^|[^a-zA-Z0-9_-])(?:kill|pkill|killall|fuser|${tmuxStopName})(?:$|[^a-zA-Z0-9_-])`);
const stdinPaths = new Set(["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0", "/proc/thread-self/fd/0"]);

function checkDepth(depth: number) {
	if (depth > DEPTH_LIMIT) throw new ParseFailure("limit");
}

function continued(line: string): boolean {
	let index = line.length;
	while (index > 0 && line[index - 1] === "\\") index--;
	return (line.length - index) % 2 === 1;
}

function ansiQuote(value: string): string {
	const simple: Record<string, string> = {
		a: "\x07",
		b: "\b",
		e: "\x1b",
		E: "\x1b",
		f: "\f",
		n: "\n",
		r: "\r",
		t: "\t",
		v: "\v",
	};
	const decoded = value.replace(
		/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|c.|[\s\S])/g,
		(sequence, code: string) => {
			if (code in simple) return simple[code] ?? sequence;
			if (["\\", "'", '"', "?"].includes(code)) return code;
			if (code.startsWith("c") && code.length === 2) return String.fromCharCode(code.toUpperCase().charCodeAt(1) ^ 64);
			if (/^[0-7]/.test(code)) return String.fromCharCode(Number.parseInt(code, 8) & 255);
			if (!/^[xuU]./.test(code)) return sequence;
			const point = Number.parseInt(code.slice(1), 16);
			return point <= 0x10ffff ? String.fromCodePoint(point) : sequence;
		},
	);
	// Bash の ANSI-C 引用は NUL 以降を語に含めない。
	return decoded.split("\0", 1)[0] ?? "";
}

class Shell {
	source: string;
	findings: Findings;
	offset: number;
	index = 0;
	nextToken: Token | undefined;
	hereDocs: HereDoc[] = [];

	constructor(source: string, findings: Findings, offset = 0) {
		this.source = source;
		this.findings = findings;
		this.offset = offset;
	}

	scan(origin: Origin, depth: number) {
		try {
			this.list(origin, depth, []);
		} catch (error) {
			if (!(error instanceof ParseFailure)) throw error;
			this.findings.failure ??= error.reason;
		}
	}

	peek(origin: Origin, depth: number) {
		this.nextToken ??= this.token(origin, depth);
		return this.nextToken;
	}

	take(origin: Origin, depth: number) {
		const token = this.peek(origin, depth);
		this.nextToken = undefined;
		return token;
	}

	expect(raw: string, origin: Origin, depth: number) {
		if (this.take(origin, depth).raw !== raw) throw new ParseFailure("syntax");
	}

	skipInlineSpace() {
		while (this.index < this.source.length) {
			const char = this.source[this.index];
			if (char === " " || char === "\t") {
				this.index++;
			} else if (this.source.startsWith("\\\n", this.index)) {
				this.index += 2;
			} else break;
		}
	}

	token(origin: Origin, depth: number): Token {
		this.skipInlineSpace();
		if (this.source[this.index] === "#") {
			const end = this.source.indexOf("\n", this.index);
			this.index = end < 0 ? this.source.length : end;
		}
		const start = this.index;
		if (start === this.source.length) {
			if (this.hereDocs.length) throw new ParseFailure("syntax");
			return { kind: "end", raw: "", start };
		}
		if (!this.source.startsWith("<(", start) && !this.source.startsWith(">(", start)) {
			redirect.lastIndex = start;
			const redirection = redirect.exec(this.source)?.[0];
			if (redirection) {
				this.index += redirection.length;
				return { kind: "redirect", raw: redirection, start };
			}
			const operator = operators.find((value) => this.source.startsWith(value, start));
			if (operator) {
				this.index += operator.length;
				return { kind: "operator", raw: operator, start };
			}
		}
		return this.word(origin, depth);
	}

	word(origin: Origin, depth: number, delimiter = false, tmux = false): Word {
		const start = this.index;
		const separator = tmux ? /[ \t\n;]/ : /[ \t\n;&|()<>]/;
		let literal = "";
		let unquoted = "";
		let dynamic = false;
		let substitution = false;
		let quotedWord = false;
		let processInput: ReadInput | undefined;
		let processEnd = -1;
		while (this.index < this.source.length) {
			const char = this.source[this.index] ?? "";
			const next = this.source[this.index + 1];
			if (separator.test(char) && !(next === "(" && (char === "<" || char === ">") && !delimiter)) break;
			if (char === "\\") {
				if (next === undefined) throw new ParseFailure("syntax");
				if (next !== "\n") {
					literal += next;
					unquoted += next;
					quotedWord = true;
				}
				this.index += 2;
			} else if (char === "'") {
				quotedWord = true;
				const end = this.source.indexOf("'", this.index + 1);
				if (end < 0) throw new ParseFailure("syntax");
				if (end > this.index + 1) unquoted += "_";
				literal += this.source.slice(this.index + 1, end);
				this.index = end + 1;
			} else if (char === '"' || (char === "$" && next === '"')) {
				quotedWord = true;
				if (char === "$") this.index++;
				const quoted = this.quoted(origin, depth, delimiter);
				if (quoted.literal || quoted.dynamic) unquoted += "_";
				literal += quoted.literal;
				dynamic ||= quoted.dynamic;
				substitution ||= quoted.substitution;
			} else if (char === "$" && next === "'") {
				quotedWord = true;
				const quoteStart = this.index + 2;
				this.index = quoteStart;
				while (this.index < this.source.length && this.source[this.index] !== "'") {
					this.index += this.source[this.index] === "\\" ? 2 : 1;
				}
				if (this.source[this.index] !== "'") throw new ParseFailure("syntax");
				const quoted = ansiQuote(this.source.slice(quoteStart, this.index));
				if (quoted) unquoted += "_";
				literal += quoted;
				this.index++;
			} else if (!delimiter && (char === "$" || char === "`" || char === "<" || char === ">")) {
				const expansion = this.expansion(origin, depth, true, (output) => {
					if (char === "<" && this.source.startsWith("<(", start)) {
						processInput = output;
						processEnd = this.index;
					}
				});
				if (expansion !== undefined) {
					dynamic = true;
					substitution ||= expansion;
					unquoted += "_";
				} else {
					literal += char;
					unquoted += char;
					this.index++;
				}
			} else {
				// 展開を含む語を実行名とオプションの静的な照合に使わない。
				if (!delimiter && ("*?[".includes(char) || (char === "~" && this.index === start))) dynamic = true;
				literal += char;
				unquoted += char;
				this.index++;
			}
		}
		return {
			kind: "word",
			raw: this.source.slice(start, this.index),
			literal: dynamic ? undefined : literal,
			quoted: quotedWord,
			substitution,
			start,
			// 引用・展開でつながる語を、途中で分割された独立語として扱わない。
			stopWord: stopArgument.test(unquoted),
			processInput: this.index === processEnd ? processInput : undefined,
		};
	}

	quoted(origin: Origin, depth: number, delimiter: boolean) {
		let literal = "";
		let dynamic = false;
		let substitution = false;
		this.index++;
		while (this.index < this.source.length) {
			const char = this.source[this.index];
			if (char === '"') {
				this.index++;
				return { literal, dynamic, substitution };
			}
			const next = this.source[this.index + 1];
			if (char === "\\" && next !== undefined && '"\\$`\n'.includes(next)) {
				if (next !== "\n") literal += next;
				this.index += 2;
				continue;
			}
			const expansion = delimiter ? undefined : this.expansion(origin, depth, false);
			if (expansion !== undefined) {
				dynamic = true;
				substitution ||= expansion;
			} else {
				literal += char;
				this.index++;
			}
		}
		throw new ParseFailure("syntax");
	}

	expansion(
		origin: Origin,
		depth: number,
		process: boolean,
		onOutput?: (output: ReadInput) => void,
	): boolean | undefined {
		const start = this.index;
		const char = this.source[start];
		const next = this.source[start + 1];
		if (char === "`") {
			let body = "";
			this.index++;
			while (this.index < this.source.length && this.source[this.index] !== "`") {
				const current = this.source[this.index];
				const escaped = this.source[this.index + 1];
				if (current === "\\" && escaped !== undefined && "\\$`\n".includes(escaped)) {
					if (escaped !== "\n") body += escaped;
					this.index += 2;
				} else {
					body += current;
					this.index++;
				}
			}
			if (this.source[this.index] !== "`") throw new ParseFailure("syntax");
			this.index++;
			new Shell(body, this.findings, this.offset + start + 1).scan(origin, depth + 1);
			return true;
		}
		if (char === "$" && next === "(" && this.source[start + 2] === "(") {
			this.index += 3;
			const substitution = this.expansionBody(")", origin, depth + 1);
			if (this.source[this.index++] !== ")") throw new ParseFailure("syntax");
			return substitution;
		}
		if ((char === "$" || (process && (char === "<" || char === ">"))) && next === "(") {
			this.index += 2;
			const outerDocs = this.hereDocs;
			this.hereDocs = [];
			const output = this.list(origin, depth + 1, [")"]);
			this.expect(")", origin, depth + 1);
			if (this.hereDocs.length) throw new ParseFailure("syntax");
			this.hereDocs = outerDocs;
			if (char === "<") onOutput?.(output ?? ((consume) => consume(undefined)));
			return true;
		}
		if (char === "$" && next === "{") {
			this.index += 2;
			return this.expansionBody("}", origin, depth + 1);
		}
		if (char === "$" && next !== undefined && /[a-zA-Z_0-9!?#$*@-]/.test(next)) {
			this.index += 2;
			return false;
		}
		return undefined;
	}

	expansionBody(close: string, origin: Origin, depth: number): boolean {
		checkDepth(depth);
		let substitution = false;
		while (this.index < this.source.length) {
			const char = this.source[this.index];
			if (char === close) {
				this.index++;
				return substitution;
			}
			const expansion = this.expansion(origin, depth, false);
			if (expansion !== undefined) substitution ||= expansion;
			else if (char === '"') {
				const quoted = this.quoted(origin, depth, false);
				substitution ||= quoted.substitution;
			} else if (char === "'") {
				const end = this.source.indexOf("'", this.index + 1);
				if (end < 0) throw new ParseFailure("syntax");
				this.index = end + 1;
			} else if (char === "(" && close === ")") {
				this.index++;
				const nested = this.expansionBody(close, origin, depth + 1);
				substitution ||= nested;
			} else this.index += char === "\\" ? 2 : 1;
		}
		throw new ParseFailure("syntax");
	}

	readHereDocs(origin: Origin, depth: number) {
		const pending = this.hereDocs;
		this.hereDocs = [];
		for (const doc of pending) {
			const start = this.index;
			for (;;) {
				if (this.index >= this.source.length) throw new ParseFailure("syntax");
				const lineStart = this.index;
				const newline = this.source.indexOf("\n", lineStart);
				const end = newline < 0 ? this.source.length : newline;
				this.index = newline < 0 ? end : end + 1;
				let line = this.source.slice(lineStart, end);
				// 引用のない heredoc では、継続行を連結した後に終端と照合する。
				if (!doc.quoted && continued(line)) {
					const parts = [];
					while (this.index < this.source.length && continued(line)) {
						parts.push(line.slice(0, -1));
						const nextBreak = this.source.indexOf("\n", this.index);
						const lineEnd = nextBreak < 0 ? this.source.length : nextBreak;
						line = this.source.slice(this.index, lineEnd);
						this.index = nextBreak < 0 ? lineEnd : lineEnd + 1;
					}
					line = parts.join("") + line;
				}
				if (doc.stripTabs) line = line.replace(/^\t+/, "");
				if (line !== doc.delimiter) continue;
				let text = this.source.slice(start, lineStart);
				if (doc.stripTabs) text = text.replace(/^\t+/gm, "");
				let dynamic = false;
				if (!doc.quoted) {
					const body = new Shell(text, this.findings, this.offset + start);
					dynamic = body.scanHereDoc(origin, depth + 1);
					text = text.replace(/\\([\\$`\n])/g, (_, escaped: string) => (escaped === "\n" ? "" : escaped));
				}
				for (const consume of doc.consumers) consume(dynamic ? undefined : text);
				break;
			}
		}
	}

	scanHereDoc(origin: Origin, depth: number) {
		checkDepth(depth);
		let dynamic = false;
		while (this.index < this.source.length) {
			const char = this.source[this.index];
			const next = this.source[this.index + 1];
			if (char === "\\" && next !== undefined && "\\$`\n".includes(next)) this.index += 2;
			else if (this.expansion(origin, depth, false) === undefined) this.index++;
			else dynamic = true;
		}
		return dynamic;
	}

	readRedirect(origin: Origin, depth: number): { fd: number; input?: ReadInput } {
		const { raw } = this.take(origin, depth);
		const explicit = /^\d+/.exec(raw)?.[0];
		const operator = raw.replace(/^(?:\d+|\{[^}]+\})/, "");
		const fd = raw.startsWith("{") ? -1 : Number(explicit ?? (operator.startsWith("<") ? 0 : 1));
		if (operator === "<<" || operator === "<<-") {
			this.skipInlineSpace();
			const word = this.word(origin, depth, true);
			if (!word.raw || word.literal === undefined) throw new ParseFailure("syntax");
			const doc: HereDoc = {
				delimiter: word.literal,
				quoted: word.quoted,
				stripTabs: operator === "<<-",
				consumers: [],
			};
			this.hereDocs.push(doc);
			return { fd, input: (consume) => doc.consumers.push(consume) };
		}
		const word = this.take(origin, depth);
		if (word.kind !== "word") throw new ParseFailure("syntax");
		if (operator === "<<<") {
			return { fd, input: (consume) => consume(word.literal === undefined ? undefined : `${word.literal}\n`) };
		}
		return { fd, input: operator === "<" ? word.processInput : undefined };
	}

	list(origin: Origin, depth: number, closers: string[]): ReadInput | undefined {
		checkDepth(depth);
		let pending = false;
		let separated = true;
		let output: ReadInput | undefined;
		let pipeInput: ReadInput | undefined;
		let statements = 0;
		for (;;) {
			const token = this.peek(origin, depth);
			if (token.kind === "end" || closers.includes(token.raw)) {
				if (pending || (token.kind === "end" && closers.length) || (!separated && token.kind === "word")) {
					throw new ParseFailure("syntax");
				}
				return statements === 1 ? output : undefined;
			}
			if (token.raw === "\n") {
				this.take(origin, depth);
				if (this.hereDocs.length) this.readHereDocs(origin, depth);
				separated = true;
			} else if ([";", "&", "&&", "||", "|", "|&"].includes(token.raw)) {
				if (separated || pending) throw new ParseFailure("syntax");
				this.take(origin, depth);
				pending = ["&&", "||", "|", "|&"].includes(token.raw);
				pipeInput = ["|", "|&"].includes(token.raw) ? (output ?? ((consume) => consume(undefined))) : undefined;
				separated = true;
			} else {
				if (!separated) throw new ParseFailure("syntax");
				output = this.statement(origin, depth, pipeInput);
				statements++;
				pipeInput = undefined;
				separated = false;
				pending = false;
			}
		}
	}

	statement(origin: Origin, depth: number, input?: ReadInput): ReadInput | undefined {
		const token = this.peek(origin, depth);
		switch (token.raw) {
			case "(":
			case "{": {
				this.take(origin, depth);
				const close = token.raw === "(" ? ")" : "}";
				if (token.raw === "(" && this.source[this.index] === "(") {
					this.index++;
					this.expansionBody(")", origin, depth + 1);
					if (this.source[this.index++] !== ")") throw new ParseFailure("syntax");
				} else {
					this.list(origin, depth + 1, [close]);
					this.expect(close, origin, depth + 1);
				}
				break;
			}
			case "if":
				this.take(origin, depth);
				this.condition(origin, depth + 1);
				break;
			case "while":
			case "until":
			case "for":
			case "select":
				this.take(origin, depth);
				this.loop(token.raw, origin, depth + 1);
				break;
			case "case":
				this.take(origin, depth);
				this.caseStatement(origin, depth + 1);
				break;
			case "!":
				this.take(origin, depth);
				checkDepth(depth + 1);
				return this.statement(origin, depth + 1, input);
			case "time": {
				this.take(origin, depth);
				if (this.peek(origin, depth).raw === "-p") this.take(origin, depth);
				if (this.peek(origin, depth).raw === "--") this.take(origin, depth);
				const next = this.peek(origin, depth);
				if (next.kind === "end" || ["\n", ";", "&", ")"].includes(next.raw)) return;
				checkDepth(depth + 1);
				return this.statement(origin === "xargs" ? "xargs" : "wrapper", depth + 1, input);
			}
			case "coproc": {
				this.take(origin, depth);
				this.coprocess(origin === "xargs" ? "xargs" : "wrapper", depth + 1);
				return;
			}
			case "[[":
				this.take(origin, depth);
				this.conditionalExpression(origin, depth);
				break;
			case "function":
				this.take(origin, depth);
				this.functionBody(this.take(origin, depth), origin, depth + 1);
				break;
			default:
				return this.simple(origin, depth, input);
		}
		while (this.peek(origin, depth).kind === "redirect") this.readRedirect(origin, depth);
	}

	condition(origin: Origin, depth: number) {
		for (;;) {
			this.list(origin, depth, ["then"]);
			this.expect("then", origin, depth);
			this.list(origin, depth, ["elif", "else", "fi"]);
			if (this.peek(origin, depth).raw !== "elif") break;
			this.take(origin, depth);
		}
		if (this.peek(origin, depth).raw === "else") {
			this.take(origin, depth);
			this.list(origin, depth, ["fi"]);
		}
		this.expect("fi", origin, depth);
	}

	loop(kind: string, origin: Origin, depth: number) {
		if (kind === "for" || kind === "select") {
			checkDepth(depth);
			const name = this.take(origin, depth);
			if (kind === "for" && name.raw === "(" && this.source[this.index] === "(") {
				this.index++;
				this.expansionBody(")", origin, depth + 1);
				if (this.source[this.index++] !== ")") throw new ParseFailure("syntax");
			} else {
				if (!identifier.test(name.raw)) throw new ParseFailure("syntax");
				if (this.peek(origin, depth).raw === "in") {
					this.take(origin, depth);
					while (this.peek(origin, depth).kind === "word") this.take(origin, depth);
				}
			}
			const separator = this.take(origin, depth).raw;
			if (separator !== ";" && separator !== "\n") throw new ParseFailure("syntax");
			this.newlines(origin, depth);
		} else this.list(origin, depth, ["do"]);
		this.expect("do", origin, depth);
		this.list(origin, depth, ["done"]);
		this.expect("done", origin, depth);
	}

	caseStatement(origin: Origin, depth: number) {
		checkDepth(depth);
		if (this.take(origin, depth).kind !== "word") throw new ParseFailure("syntax");
		this.newlines(origin, depth);
		this.expect("in", origin, depth);
		for (;;) {
			this.newlines(origin, depth);
			if (this.peek(origin, depth).raw === "esac") {
				this.take(origin, depth);
				return;
			}
			if (this.peek(origin, depth).raw === "(") this.take(origin, depth);
			for (;;) {
				if (this.take(origin, depth).kind !== "word") throw new ParseFailure("syntax");
				if (this.peek(origin, depth).raw !== "|") break;
				this.take(origin, depth);
			}
			this.expect(")", origin, depth);
			this.list(origin, depth, [";;", ";&", ";;&", "esac"]);
			if (this.peek(origin, depth).raw !== "esac") this.take(origin, depth);
		}
	}

	newlines(origin: Origin, depth: number) {
		while (this.peek(origin, depth).raw === "\n") {
			this.take(origin, depth);
			if (this.hereDocs.length) this.readHereDocs(origin, depth);
		}
	}

	conditionalExpression(origin: Origin, depth: number) {
		for (;;) {
			const token = this.take(origin, depth);
			if (token.kind === "end") throw new ParseFailure("syntax");
			if (token.raw === "]]") return;
		}
	}

	functionBody(name: Token, origin: Origin, depth: number) {
		checkDepth(depth);
		if (!identifier.test(name.raw)) throw new ParseFailure("syntax");
		if (this.peek(origin, depth).raw === "(") {
			this.take(origin, depth);
			this.expect(")", origin, depth);
		}
		this.newlines(origin, depth);
		if (!["{", "("].includes(this.peek(origin, depth).raw)) throw new ParseFailure("syntax");
		this.statement(origin, depth);
	}

	coprocess(origin: Origin, depth: number) {
		checkDepth(depth);
		const first = this.peek(origin, depth);
		if (first.kind !== "word" || !identifier.test(first.raw) || compoundStarts.includes(first.raw)) {
			this.statement(origin, depth);
			return;
		}
		this.take(origin, depth);
		// 複合コマンドの直前だけ、最初の識別子を coproc の名前として扱う。
		if (compoundStarts.includes(this.peek(origin, depth).raw)) this.statement(origin, depth);
		else this.simple(origin, depth, undefined, first);
	}

	simple(origin: Origin, depth: number, input?: ReadInput, first?: Word): ReadInput | undefined {
		const words: Word[] = first ? [first] : [];
		let consumed = first !== undefined;
		let redirectedOutput = false;
		for (;;) {
			const token = this.peek(origin, depth);
			if (token.kind === "redirect") {
				const redirection = this.readRedirect(origin, depth);
				if (redirection.fd === 0) input = redirection.input;
				if (redirection.fd === 1) redirectedOutput = true;
				consumed = true;
				continue;
			}
			if (token.kind !== "word") break;
			this.take(origin, depth);
			if (!consumed && identifier.test(token.raw) && this.peek(origin, depth).raw === "(") {
				this.functionBody(token, origin, depth + 1);
				return;
			}
			consumed = true;
			if (!words.length && assignment.test(token.raw)) {
				if (token.raw.endsWith("=") && this.source[this.index] === "(" && !this.nextToken) {
					this.index++;
					this.arrayAssignment(origin, depth + 1);
				}
			} else words.push(token);
		}
		if (!consumed) throw new ParseFailure("syntax");
		const output = this.inspect(words, origin, depth, input);
		return redirectedOutput ? undefined : output;
	}

	arrayAssignment(origin: Origin, depth: number) {
		checkDepth(depth);
		for (;;) {
			const token = this.take(origin, depth);
			if (token.raw === ")") return;
			if (token.kind !== "word" && token.raw !== "\n") throw new ParseFailure("syntax");
		}
	}

	scanTmux(depth: number) {
		try {
			checkDepth(depth);
			const words: Word[] = [];
			while (this.index < this.source.length) {
				this.skipInlineSpace();
				if (this.index >= this.source.length) break;
				const char = this.source[this.index];
				if (char === "#" && this.source[this.index + 1] !== "{") {
					const end = this.source.indexOf("\n", this.index);
					this.index = end < 0 ? this.source.length : end;
				} else if (char === ";" || char === "\n") {
					words.push({ kind: "word", raw: ";", literal: ";", quoted: false, substitution: false, start: this.index++ });
				} else words.push(this.word("wrapper", depth, true, true));
			}
			const command: Word = {
				kind: "word",
				raw: "tmux",
				literal: "tmux",
				quoted: false,
				substitution: false,
				start: 0,
			};
			this.inspect([command, ...words], "wrapper", depth, undefined, true);
		} catch (error) {
			if (!(error instanceof ParseFailure)) throw error;
			this.findings.failure ??= error.reason;
		}
	}

	inspect(words: Word[], origin: Origin, depth: number, input?: ReadInput, tmuxText = false): ReadInput | undefined {
		checkDepth(depth);
		const command = words[0];
		if (!command) return;
		const position = this.offset + command.start;
		const name = command.literal?.split("/").at(-1);
		const args = words.slice(1);
		const previousDenial = this.findings.denial;
		try {
			if (name === undefined) throw new ParseFailure("syntax");
			let output: ReadInput | undefined;
			const reason = inspectCommand(name, command, args, origin, {
				command: (next, nextOrigin) => {
					output = this.inspect(next, nextOrigin, depth + 1, input);
				},
				script: (script) => new Shell(script, this.findings, position).scan("wrapper", depth + 1),
				tmuxScript: (script) => new Shell(script, this.findings, position).scanTmux(depth + 1),
				tmuxArgs: (args) => this.inspect([command, ...args], "wrapper", depth + 1, undefined, tmuxText),
				tmuxText,
				unknown: () => {
					this.findings.failure ??= "wrapper";
				},
				read: (scan, read = input) =>
					read?.((body) => {
						if (body === undefined) this.findings.failure ??= "wrapper";
						else scan(body);
					}),
				allow: () => {
					this.findings.listed = true;
				},
			});
			if (reason) this.findings.deny(position, reason);
			return output ?? staticOutput(name, args, input);
		} catch (error) {
			if (!(error instanceof ParseFailure)) throw error;
			this.findings.failure ??= error.reason;
		} finally {
			// 見つかった停止命令の理由を保ち、実行位置が分からない引数も共通規則で止める。
			if (this.findings.denial === previousDenial && args.some((word) => word.stopWord)) {
				this.findings.deny(position, "stop-word");
			}
		}
	}
}

function staticOutput(name: string, args: Word[], input?: ReadInput): ReadInput | undefined {
	if (name === "cat" && (!args.length || (args.length === 1 && args[0]?.literal === "-"))) return input;
	if (name !== "echo" && name !== "printf") return;
	const values = args.map((word) => word.literal);
	if (values.some((value) => value === undefined)) return;
	let output: string;
	if (name === "echo") {
		if (values.some((value) => value?.includes("\\"))) return;
		let start = 0;
		let newline = true;
		while (/^-[neE]+$/.test(values[start] ?? "")) {
			if (values[start]?.includes("n")) newline = false;
			start++;
		}
		output = values.slice(start).join(" ") + (newline ? "\n" : "");
	} else {
		const [format, ...operands] = values;
		if (format === "%s" || format === "%s\\n") {
			const suffix = format === "%s" ? "" : "\n";
			output = (operands.length ? operands : [""]).map((value) => `${value}${suffix}`).join("");
		} else if (format !== undefined && !format.startsWith("-") && /^(?:[^%\\]|\\n)*$/.test(format)) {
			output = format.replaceAll("\\n", "\n");
		} else return;
	}
	return (consume) => consume(output);
}

function killReason(command: Word, args: Word[], origin: Origin): SignalReason | undefined {
	if (origin === "xargs") return "xargs-kill";
	if (origin === "wrapper") return "wrapped-kill";
	if (command.raw !== "kill") return "alternate-kill";
	let index = 0;
	if (["-INT", "-TERM", "-9", "-0"].includes(args[0]?.raw ?? "")) index++;
	const endOptions = args[index]?.raw === "--";
	if (endOptions) index++;
	const target = args[index];
	if (!target) return "missing-target";
	const raw = target.raw;
	const literal = target.literal;
	if (!endOptions && literal?.startsWith("-")) {
		if (literal === "-1" || (/^-[1-9][0-9]*$/.test(literal) && index > 0 && args.length === index + 1)) {
			return "negative-target";
		}
		return "unlisted-option";
	}
	if (args.length > index + 1) return "multiple-targets";
	if (target.substitution) return "command-substitution";
	if (literal === "") return "missing-target";
	if (literal === "0") return "zero-target";
	if (literal && /^-[0-9]+$/.test(literal)) return "negative-target";
	if (/^\$[a-zA-Z_][a-zA-Z_0-9]*$/.test(raw)) return "unquoted-variable";
	if (/^(?:[1-9][0-9]*|\$!|%1|"\$[a-zA-Z_][a-zA-Z_0-9]*")$/.test(raw)) return;
	return "unlisted-target";
}

type Options = {
	interspersed?: boolean;
	flags?: string;
	values?: string;
	optional?: string;
	longFlags?: string[];
	longValues?: string[];
	longOptional?: string[];
};

const wrapperOptions: Record<string, Options> = {
	command: { flags: "pvV" },
	builtin: {},
	exec: { flags: "cl", values: "a" },
	env: {
		flags: "i0v",
		values: "uCS",
		longFlags: ["ignore-environment", "null", "debug", "list-signal-handling", "help", "version"],
		longValues: ["unset", "chdir", "split-string", "argv0"],
		longOptional: ["block-signal", "default-signal", "ignore-signal"],
	},
	sudo: {
		flags: "AbEHikKlnPSVv",
		values: "CDgphrRtuTU",
		longFlags: [
			"askpass",
			"background",
			"preserve-env",
			"set-home",
			"login",
			"reset-timestamp",
			"remove-timestamp",
			"list",
			"non-interactive",
			"preserve-groups",
			"stdin",
			"version",
			"validate",
		],
		longValues: [
			"close-from",
			"chdir",
			"group",
			"host",
			"prompt",
			"chroot",
			"role",
			"type",
			"user",
			"command-timeout",
			"other-user",
		],
	},
	timeout: {
		flags: "v",
		values: "ks",
		longFlags: ["foreground", "preserve-status", "verbose", "help", "version"],
		longValues: ["kill-after", "signal"],
	},
	nice: { values: "n", longValues: ["adjustment"], longFlags: ["help", "version"] },
	nohup: { longFlags: ["help", "version"] },
	time: { flags: "p" },
	setsid: { flags: "fcw", longFlags: ["fork", "ctty", "wait", "help", "version"] },
	stdbuf: { values: "ioe", longValues: ["input", "output", "error"], longFlags: ["help", "version"] },
	nsenter: {
		flags: "aFfP",
		values: "tSG",
		optional: "mupinUCTrw",
		longFlags: ["all", "no-fork", "preserve-credentials", "follow-context", "help", "version"],
		longValues: ["target", "setuid", "setgid"],
		longOptional: ["mount", "uts", "ipc", "net", "pid", "user", "cgroup", "time", "root", "wd"],
	},
	"systemd-run": {
		flags: "qPrtGdhS",
		values: "uMpEH",
		longFlags: [
			"user",
			"system",
			"scope",
			"remain-after-exit",
			"send-sighup",
			"wait",
			"collect",
			"pipe",
			"pty",
			"quiet",
			"no-block",
			"no-ask-password",
			"slice-inherit",
			"same-dir",
			"shell",
			"on-timezone-change",
			"on-clock-change",
			"help",
			"version",
		],
		longValues: [
			"unit",
			"description",
			"slice",
			"property",
			"service-type",
			"uid",
			"gid",
			"nice",
			"working-directory",
			"setenv",
			"machine",
			"host",
			"on-calendar",
			"on-active",
			"on-boot",
			"on-startup",
			"on-unit-active",
			"on-unit-inactive",
			"timer-property",
			"path-property",
			"socket-property",
			"expand-environment",
		],
	},
	xargs: {
		flags: "0oprtx",
		values: "aEdILnPs",
		optional: "eil",
		longFlags: [
			"null",
			"open-tty",
			"no-run-if-empty",
			"interactive",
			"verbose",
			"exit",
			"show-limits",
			"help",
			"version",
		],
		longValues: ["arg-file", "delimiter", "max-args", "max-procs", "max-chars", "process-slot-var"],
		longOptional: ["eof", "replace", "max-lines"],
	},
	tmux: { flags: "2CDlNuvV", values: "cfLST" },
};

type Option = { flag: string; value?: Word };
function scanOptions(args: Word[], spec: Options, callback: (option: Option) => void, start = 0) {
	let index = start;
	for (; index < args.length; index++) {
		const word = args[index];
		if (!word) break;
		const option = word.literal;
		if (option === "--") return index + 1;
		if (option === undefined && word.raw.startsWith("-")) throw new ParseFailure("wrapper");
		if (option === undefined || option === "-" || !option.startsWith("-")) {
			if (spec.interspersed) continue;
			break;
		}
		if (option.startsWith("--")) {
			const split = option.indexOf("=");
			const flag = split < 0 ? option.slice(2) : option.slice(2, split);
			const attached = split < 0 ? undefined : option.slice(split + 1);
			if (spec.longFlags?.includes(flag) && attached === undefined) callback({ flag });
			else if (spec.longValues?.includes(flag) || spec.longOptional?.includes(flag)) {
				let value: Word | undefined;
				if (attached !== undefined) value = { ...word, literal: attached };
				else if (spec.longValues?.includes(flag)) {
					value = args[++index];
					if (!value) throw new ParseFailure("wrapper");
				}
				callback({ flag, value });
			} else throw new ParseFailure("wrapper");
			continue;
		}
		for (let short = 1; short < option.length; short++) {
			const flag = option[short] ?? "";
			if (spec.flags?.includes(flag)) {
				callback({ flag });
				continue;
			}
			const required = spec.values?.includes(flag) ?? false;
			if (!required && !spec.optional?.includes(flag)) throw new ParseFailure("wrapper");
			const attached = option.slice(short + 1);
			let value: Word | undefined;
			if (attached) value = { ...word, literal: attached };
			else if (required) {
				value = args[++index];
				if (!value) throw new ParseFailure("wrapper");
			}
			callback({ flag, value });
			break;
		}
	}
	return index;
}

type Inspect = {
	command: (words: Word[], origin: Origin) => void;
	script: (body: string) => void;
	tmuxScript: (body: string) => void;
	tmuxArgs: (words: Word[]) => void;
	tmuxText: boolean;
	unknown: () => void;
	read: (scan: (body: string) => void, read?: ReadInput) => void;
	allow: () => void;
};

function shellCode(args: Word[], inspect: Inspect) {
	let command = false;
	let stdin = false;
	let index = 0;
	for (; index < args.length; index++) {
		const word = args[index];
		const option = word?.literal;
		if (!word || (option === undefined && !word.processInput)) throw new ParseFailure("wrapper");
		if (option === "--" || option === "-") {
			index++;
			break;
		}
		if (option === undefined || !/^[+-]/.test(option)) break;
		if (option === "--help" || option === "--version") return;
		if (["--rcfile", "--init-file"].includes(option)) {
			if (!args[++index]) throw new ParseFailure("wrapper");
			continue;
		}
		if (/^--(?:noprofile|norc|posix|restricted|verbose|login|debugger|noediting)$/.test(option)) continue;
		if (!/^[+-][a-zA-Z]+$/.test(option)) throw new ParseFailure("wrapper");
		// bash/sh は -c を見ても前置オプションを読み続け、残った先頭の引数を本文にする。
		for (const flag of option.slice(1)) {
			if ((flag === "o" || flag === "O") && !args[++index]) throw new ParseFailure("wrapper");
			if (option.startsWith("-")) {
				if (flag === "c") command = true;
				if (flag === "s") stdin = true;
			}
		}
	}
	if (command) inspectBody(args[index], inspect.script);
	else if (stdin || index === args.length) inspect.read(inspect.script);
	else inspectScriptSource(args[index], inspect);
}

function inspectScriptSource(word: Word | undefined, inspect: Inspect) {
	if (word?.processInput) inspect.read(inspect.script, word.processInput);
	else if (stdinPaths.has(word?.literal ?? "")) inspect.read(inspect.script);
}

function inspectBody(word: Word | undefined, scan: (body: string) => void) {
	if (word?.literal === undefined) throw new ParseFailure("wrapper");
	scan(word.literal);
}

const tmuxExecutors: Record<
	string,
	{ alias?: string; options: Options; role: "shell" | "run" | "if" | "command" | "menu" | "source"; skip?: number }
> = {
	"new-session": { alias: "new", options: { flags: "AdDEPX", values: "cefFnstxy" }, role: "shell" },
	"new-window": { alias: "neww", options: { flags: "abdkPS", values: "ceFnt" }, role: "shell" },
	"split-window": { alias: "splitw", options: { flags: "bdfhIvPZ", values: "celpFt" }, role: "shell" },
	"respawn-pane": { alias: "respawnp", options: { flags: "k", values: "cet" }, role: "shell" },
	"respawn-window": { alias: "respawnw", options: { flags: "k", values: "cet" }, role: "shell" },
	"display-popup": { alias: "popup", options: { flags: "BCE", values: "bcdehsStTwxy" }, role: "shell" },
	"pipe-pane": { alias: "pipep", options: { flags: "IOo", values: "t" }, role: "run" },
	"run-shell": { alias: "run", options: { flags: "bC", values: "cdt" }, role: "run" },
	"if-shell": { alias: "if", options: { flags: "bF", values: "t" }, role: "if" },
	"confirm-before": { alias: "confirm", options: { flags: "by", values: "cpt" }, role: "command" },
	"command-prompt": { alias: "commandp", options: { flags: "1bFikN", values: "IptT" }, role: "command" },
	"set-hook": { options: { flags: "agpRuw", values: "t" }, role: "command", skip: 1 },
	"bind-key": { alias: "bind", options: { flags: "nr", values: "NT" }, role: "command", skip: 1 },
	"choose-tree": { options: { flags: "GNrswZ", values: "FfKOt" }, role: "command" },
	"choose-client": { options: { flags: "NrZ", values: "FfKOt" }, role: "command" },
	"choose-buffer": { options: { flags: "NZr", values: "FfKOt" }, role: "command" },
	"display-panes": { alias: "displayp", options: { flags: "bN", values: "dt" }, role: "command" },
	"display-menu": { alias: "menu", options: { flags: "O", values: "bcCHsStTxy" }, role: "menu" },
	"source-file": { alias: "source", options: { flags: "Fnqv", values: "t" }, role: "source" },
};

function tmuxList(args: Word[], text: boolean): Word[][] {
	const commands: Word[][] = [];
	let words: Word[] = [];
	let braces = 0;
	for (const word of args) {
		const value = word.literal;
		if (!word.quoted && value === "{") braces++;
		if (!word.quoted && value === "}") braces--;
		if (braces < 0 || braces > DEPTH_LIMIT) throw new ParseFailure("wrapper");
		const separator = text ? word.raw === ";" && !word.quoted : value?.endsWith(";") && !value.endsWith("\\;");
		if (braces === 0 && separator) {
			if (value !== ";") words.push({ ...word, literal: value?.slice(0, -1) });
			commands.push(words);
			words = [];
		} else words.push(word);
	}
	if (braces) throw new ParseFailure("wrapper");
	commands.push(words);
	return commands;
}

function tmuxArgument(args: Word[], start: number, inspect: Inspect): number {
	const word = args[start];
	if (word?.raw !== "{") {
		if (word?.literal === undefined) inspect.unknown();
		else inspect.tmuxScript(word.literal);
		return start + 1;
	}
	let braces = 1;
	for (let index = start + 1; index < args.length; index++) {
		if (args[index]?.raw === "{") braces++;
		if (args[index]?.raw === "}") braces--;
		if (braces === 0) {
			inspect.tmuxArgs(args.slice(start + 1, index));
			return index + 1;
		}
	}
	throw new ParseFailure("wrapper");
}

// tmux 3.4 の全コマンド名。略記の一意性は実行できないものも含めた全体で決まるので、列挙を絞らない。
const tmuxAllNames = [
	"attach-session",
	"bind-key",
	"break-pane",
	"capture-pane",
	"choose-buffer",
	"choose-client",
	"choose-tree",
	"clear-history",
	"clear-prompt-history",
	"clock-mode",
	"command-prompt",
	"confirm-before",
	"copy-mode",
	"customize-mode",
	"delete-buffer",
	"detach-client",
	"display-menu",
	"display-message",
	"display-panes",
	"display-popup",
	"find-window",
	"has-session",
	"if-shell",
	"join-pane",
	"kill-pane",
	"kill-server",
	"kill-session",
	"kill-window",
	"last-pane",
	"last-window",
	"link-window",
	"list-buffers",
	"list-clients",
	"list-commands",
	"list-keys",
	"list-panes",
	"list-sessions",
	"list-windows",
	"load-buffer",
	"lock-client",
	"lock-server",
	"lock-session",
	"move-pane",
	"move-window",
	"new-session",
	"new-window",
	"next-layout",
	"next-window",
	"paste-buffer",
	"pipe-pane",
	"previous-layout",
	"previous-window",
	"refresh-client",
	"rename-session",
	"rename-window",
	"resize-pane",
	"resize-window",
	"respawn-pane",
	"respawn-window",
	"rotate-window",
	"run-shell",
	"save-buffer",
	"select-layout",
	"select-pane",
	"select-window",
	"send-keys",
	"send-prefix",
	"server-access",
	"set-buffer",
	"set-environment",
	"set-hook",
	"set-option",
	"set-window-option",
	"show-buffer",
	"show-environment",
	"show-hooks",
	"show-messages",
	"show-options",
	"show-prompt-history",
	"show-window-options",
	"source-file",
	"split-window",
	"start-server",
	"suspend-client",
	"swap-pane",
	"swap-window",
	"switch-client",
	"unbind-key",
	"unlink-window",
	"wait-for",
];

// tmux の解決と同じく、別名・正式名の完全一致を先に見て、次に正式名の前方一致が一意のときだけ採る。
function tmuxResolve(name: string): string | undefined {
	for (const [full, spec] of Object.entries(tmuxExecutors)) {
		if (full === name || spec.alias === name) return full;
	}
	if (!name) return undefined;
	const matches = tmuxAllNames.filter((full) => full.startsWith(name));
	return matches.length === 1 ? matches[0] : undefined;
}

function tmuxSubcommand(name: string, args: Word[], inspect: Inspect) {
	const full = tmuxResolve(name);
	const spec = full === undefined ? undefined : tmuxExecutors[full];
	if (!spec) return;
	const flags = new Set<string>();
	const start = scanOptions(args, spec.options, ({ flag }) => flags.add(flag)) + (spec.skip ?? 0);
	const body = args.slice(start);
	if (!body.length) return;
	switch (spec.role) {
		case "shell":
			if (body.length === 1) inspectBody(body[0], inspect.script);
			else inspect.command(body, "wrapper");
			break;
		case "run":
			if (flags.has("C")) tmuxArgument(body, 0, inspect);
			else inspectBody(body[0], inspect.script);
			break;
		case "if": {
			if (!flags.has("F")) {
				const condition = body[0]?.literal;
				if (condition === undefined) inspect.unknown();
				else inspect.script(condition);
			}
			const alternative = tmuxArgument(body, 1, inspect);
			if (alternative < body.length) tmuxArgument(body, alternative, inspect);
			break;
		}
		case "command":
			if (body.length === 1 || body[0]?.raw === "{") tmuxArgument(body, 0, inspect);
			else inspect.tmuxArgs(body);
			break;
		case "menu":
			for (let index = 0; index < body.length; ) {
				const label = body[index++]?.literal;
				if (label === undefined) {
					inspect.unknown();
					return;
				}
				if (label !== "") index = tmuxArgument(body, index + 1, inspect);
			}
			break;
		case "source":
			if (body.some((word) => word.literal === "-" || stdinPaths.has(word.literal ?? ""))) {
				inspect.read(inspect.tmuxScript);
			}
			break;
	}
}

function inspectTmux(args: Word[], inspect: Inspect): SignalReason | undefined {
	const start = scanOptions(args, wrapperOptions.tmux ?? {}, ({ flag, value }) => {
		if (flag === "c") inspectBody(value, inspect.script);
	});
	let unknown = false;
	for (const [command, ...body] of tmuxList(args.slice(start), inspect.tmuxText)) {
		if (!command) continue;
		const name = command.literal;
		if (name && tmuxStop.test(name)) return "tmux-kill";
		try {
			if (name === undefined) throw new ParseFailure("wrapper");
			tmuxSubcommand(name, body, inspect);
		} catch (error) {
			if (!(error instanceof ParseFailure) || error.reason !== "wrapper") throw error;
			unknown = true;
		}
	}
	if (unknown) throw new ParseFailure("wrapper");
}

const shellNames = new Set([
	"sh",
	"bash",
	"rbash",
	"ash",
	"dash",
	"ksh",
	"ksh93",
	"mksh",
	"pdksh",
	"yash",
	"zsh",
	"fish",
	"csh",
	"tcsh",
]);
const suOptions: Options = {
	flags: "flmpPT",
	values: "cCgsGwu",
	longFlags: ["fast", "login", "preserve-environment", "pty", "no-pty", "help", "version"],
	longValues: ["command", "session-command", "group", "supp-group", "shell", "whitelist-environment", "user"],
};
const watchOptions: Options = {
	flags: "bcCegprtwxhv",
	values: "nq",
	optional: "d",
	longFlags: [
		"beep",
		"color",
		"no-color",
		"errexit",
		"chgexit",
		"precise",
		"no-rerun",
		"no-title",
		"no-wrap",
		"exec",
		"help",
		"version",
	],
	longValues: ["interval", "shots", "equexit"],
	longOptional: ["differences"],
};
const parallelOptions: Options = {
	flags: "0kqurvXx",
	values: "aEdIjLNPSs",
	longFlags: [
		"null",
		"keep-order",
		"ungroup",
		"line-buffer",
		"group",
		"verbose",
		"no-run-if-empty",
		"dry-run",
		"help",
		"version",
	],
	longValues: [
		"jobs",
		"arg-file",
		"delimiter",
		"max-args",
		"max-lines",
		"replace",
		"colsep",
		"sshlogin",
		"arg-sep",
		"arg-file-sep",
	],
};
const scriptOptions: Options = {
	// util-linux の script は出力ファイルの後にあるオプションも読む。
	interspersed: true,
	flags: "aefqVh",
	values: "cIOTBmEo",
	optional: "t",
	longFlags: ["append", "return", "flush", "force", "quiet", "help", "version"],
	longValues: ["command", "echo", "log-in", "log-out", "log-io", "log-timing", "logging-format", "output-limit"],
	longOptional: ["timing"],
};

function inspectSu(name: string, args: Word[], inspect: Inspect) {
	let direct = false;
	const option = ({ flag, value }: Option) => {
		if (["c", "C", "command", "session-command"].includes(flag)) inspectBody(value, inspect.script);
		if (["u", "user"].includes(flag)) direct = true;
	};
	let start = scanOptions(args, suOptions, option);
	if (direct && name === "runuser") inspect.command(args.slice(start), "wrapper");
	else {
		if (args[start]?.literal === "-") start++;
		if (args[start]) {
			const after = scanOptions(args, suOptions, option, start + 1);
			// user の後の「--」以降はシェルへ渡る引数なので、そこにある -c の本文も読む。
			if (args[after - 1]?.literal === "--") scanOptions(args, suOptions, option, after);
		}
	}
}

function inspectFind(args: Word[], inspect: Inspect) {
	const predicates = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
	const operands = new Set([
		"-name",
		"-iname",
		"-path",
		"-ipath",
		"-wholename",
		"-iwholename",
		"-lname",
		"-ilname",
		"-regex",
		"-iregex",
		"-printf",
		"-fprintf",
		"-fprint",
		"-fprint0",
		"-fls",
		"-samefile",
		"-newer",
		"-type",
		"-xtype",
		"-user",
		"-group",
	]);
	for (let index = 0; index < args.length; index++) {
		const value = args[index]?.literal;
		if (value && predicates.has(value)) {
			const start = index + 1;
			while (++index < args.length && ![";", "+"].includes(args[index]?.literal ?? "")) {
				/* 実行引数の終端まで進む。 */
			}
			inspect.command(args.slice(start, index), "wrapper");
		} else if (value && operands.has(value)) index += value === "-fprintf" ? 2 : 1;
	}
}

function inspectTemplate(name: string, args: Word[], inspect: Inspect) {
	let direct = false;
	let query = false;
	const separators = new Map([
		[":::", true],
		[":::+", true],
		["::::", false],
		["::::+", false],
	]);
	const start = scanOptions(args, name === "watch" ? watchOptions : parallelOptions, ({ flag, value }) => {
		if (name === "watch" && ["x", "exec"].includes(flag)) direct = true;
		if (["help", "version", "dry-run"].includes(flag)) query = true;
		if (name === "watch" && ["h", "v"].includes(flag)) query = true;
		if (["arg-sep", "arg-file-sep"].includes(flag) && value?.literal !== undefined)
			separators.set(value.literal, flag === "arg-sep");
	});
	if (query) return;
	let body = args.slice(start);
	if (name === "parallel") {
		const separator = body.findIndex((word) => separators.has(word.literal ?? ""));
		if (separator === 0) {
			let inline = false;
			for (const word of body) {
				const mode = separators.get(word.literal ?? "");
				if (mode !== undefined) inline = mode;
				else if (inline) {
					if (word.literal === undefined) inspect.unknown();
					else inspect.script(word.literal);
				}
			}
			return;
		}
		if (separator >= 0) body = body.slice(0, separator);
		if (!body.length) {
			inspect.read(inspect.script);
			return;
		}
	}
	if (direct) inspect.command(body, "wrapper");
	else {
		const code = body.map((word) => word.literal);
		if (code.some((value) => value === undefined)) throw new ParseFailure("wrapper");
		if (code.length) inspect.script(code.join(" "));
	}
}

function inspectFuser(args: Word[]): SignalReason | undefined {
	// fuser はファイル名の後のオプションも処理する。
	let unknown = false;
	for (let index = 0; index < args.length; index++) {
		const option = args[index]?.literal;
		if (option === undefined) {
			unknown = true;
			continue;
		}
		if (option === "--") break;
		if (option === "--kill") return "fuser-kill";
		if (option === "--namespace") {
			if (!args[++index]) unknown = true;
			continue;
		}
		if (
			/^--(?:namespace=.+|all|ipv4|ipv6|interactive|list-signals|mount|ismountpoint|silent|user|verbose|writeonly|help|version)$/.test(
				option,
			)
		)
			continue;
		if (!option.startsWith("-") || option === "-" || /^-(?:[A-Z][A-Z0-9]*|[0-9]+)$/.test(option)) continue;
		const namespace = option.indexOf("n", 1);
		const flags = namespace < 0 ? option.slice(1) : option.slice(1, namespace);
		if (!option.startsWith("--") && /^[46afiklmMsuvw]*$/.test(flags)) {
			if (flags.includes("k")) return "fuser-kill";
			if (namespace === option.length - 1 && !args[++index]) unknown = true;
		} else unknown = true;
	}
	if (unknown) throw new ParseFailure("wrapper");
}

function inspectWrapper(name: string, args: Word[], spec: Options, origin: Origin, inspect: Inspect) {
	let query = false;
	let split = false;
	const first = args[0]?.literal ?? "";
	const skipFirst = name === "nice" && /^-[0-9]+$/.test(first);
	let start = scanOptions(
		args,
		spec,
		({ flag }) => {
			if (name === "command" && (flag === "v" || flag === "V")) query = true;
			if (name === "env" && (flag === "S" || flag === "split-string")) split = true;
			if (name === "sudo" && ["l", "V", "v", "list", "version", "validate"].includes(flag)) query = true;
			if (["help", "version"].includes(flag) || (name === "systemd-run" && flag === "h")) query = true;
		},
		skipFirst ? 1 : 0,
	);
	if (query) return;
	if (split) throw new ParseFailure("wrapper");
	if (name === "env" || name === "sudo") {
		if (name === "env" && args[start]?.literal === "-") start++;
		while (assignment.test(args[start]?.raw ?? "")) start++;
		if (name === "sudo" && args[start]?.literal?.startsWith("-")) throw new ParseFailure("wrapper");
	}
	if (name === "timeout") {
		if (!/^\d+(?:\.\d*)?[smhd]?$|^\.\d+[smhd]?$/.test(args[start]?.literal ?? "")) throw new ParseFailure("wrapper");
		start++;
	}
	const next = name === "xargs" || origin === "xargs" ? "xargs" : "wrapper";
	inspect.command(args.slice(start), next);
}

function inspectCommand(
	name: string,
	command: Word,
	args: Word[],
	origin: Origin,
	inspect: Inspect,
): SignalReason | undefined {
	if (stdinPaths.has(command.literal ?? "")) {
		inspect.read(inspect.script);
		return;
	}
	if (shellNames.has(name)) {
		shellCode(args, inspect);
		return;
	}
	switch (name) {
		case "pkill":
		case "killall":
			return name;
		case "kill": {
			const reason = killReason(command, args, origin);
			if (!reason) inspect.allow();
			return reason;
		}
		case "su":
		case "runuser":
			inspectSu(name, args, inspect);
			return;
		case "busybox":
		case "toybox":
			if (!args[0]?.literal?.startsWith("-")) inspect.command(args, "wrapper");
			return;
		case "find":
			inspectFind(args, inspect);
			return;
		case "watch":
		case "parallel":
			inspectTemplate(name, args, inspect);
			return;
		case "eval": {
			const start = scanOptions(args, {}, () => {});
			const code = args.slice(start).map((word) => word.literal);
			if (code.some((value) => value === undefined)) throw new ParseFailure("wrapper");
			inspect.script(code.join(" "));
			return;
		}
		case "source":
		case ".": {
			const start = scanOptions(args, { values: "p" }, () => {});
			inspectScriptSource(args[start], inspect);
			return;
		}
		case "trap": {
			let query = false;
			const start = scanOptions(args, { flags: "lp" }, () => {
				query = true;
			});
			const action = args[start];
			if (!query && action && action.literal !== "-") inspectBody(action, inspect.script);
			return;
		}
		case "script":
			scanOptions(args, scriptOptions, ({ flag, value }) => {
				if (flag === "c" || flag === "command") inspectBody(value, inspect.script);
			});
			return;
		case "tmux":
			return inspectTmux(args, inspect);
		case "fuser":
			return inspectFuser(args);
	}
	if (Object.hasOwn(wrapperOptions, name)) {
		const spec = wrapperOptions[name];
		if (spec) inspectWrapper(name, args, spec, origin, inspect);
	}
}

export function classifySignalCommand(source: string): SignalDecision {
	// Unicode モードでは正しいサロゲートペアは一つのコードポイントとして扱われる。
	if (source.includes("\0") || /[\uD800-\uDFFF]/u.test(source)) return { kind: "indeterminate", reason: "input" };
	if (Buffer.byteLength(source) > COMMAND_LIMIT) return { kind: "indeterminate", reason: "limit" };
	const findings = new Findings();
	new Shell(source, findings).scan("shell", 0);
	return findings.decision();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function hookDecision(): Promise<SignalDecision> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
		size += chunk.length;
		// 上限超過後も EOF まで読み、書き手を SIGPIPE に巻き込まない。
		if (size > JSON_LIMIT) chunks.length = 0;
		else chunks.push(chunk);
	}
	if (size > JSON_LIMIT) return { kind: "indeterminate", reason: "limit" };
	try {
		const source = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
		const input: unknown = JSON.parse(source);
		if (isRecord(input) && isRecord(input.tool_input) && typeof input.tool_input.command === "string") {
			return classifySignalCommand(input.tool_input.command);
		}
	} catch {
		return { kind: "indeterminate", reason: "input" };
	}
	return { kind: "indeterminate", reason: "input" };
}

function isEntryPoint(path: string | undefined): boolean {
	if (!path) return false;
	try {
		return realpathSync(path) === realpathSync(new URL(import.meta.url));
	} catch {
		return false;
	}
}

if (isEntryPoint(process.argv[1])) {
	const result = await hookDecision();
	if (result.kind === "deny") {
		process.stdout.write(`${result.reason}\n`);
		process.exitCode = 2;
	} else if (result.kind === "indeterminate") process.exitCode = 3;
}
