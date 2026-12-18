interface JsonLocation {
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly column: number;
}

// Textarea selections use UTF-16 offsets. Count a surrogate pair as one character
// in the displayed column and select both code units when that character is invalid.
function locate(text: string, start: number): JsonLocation {
  let line = 1;
  let column = 1;
  for (let i = 0; i < start; i++) {
    if (text[i] === '\r' || text[i] === '\n') {
      if (text[i] === '\r' && text[i + 1] === '\n') i++;
      line++;
      column = 1;
    } else {
      if ((text.codePointAt(i) ?? 0) > 0xffff) i++;
      column++;
    }
  }
  const length = start === text.length ? 0 : (text.codePointAt(start) ?? 0) > 0xffff ? 2 : 1;
  return { start, end: start + length, line, column };
}

/** JSON.parse owns acceptance. Only scan rejected text: V8 omits the offset for
 * many unexpected tokens and may quote arbitrary user input in its message.
 * Walk once without recursion, evaluating data or repairing the draft. */
function syntaxOffset(text: string): number {
  let at = 0;
  const close: string[] = [];
  let expect: 'value' | 'key' | 'colon' | 'separator' = 'value';
  const spaces = () => {
    while (at < text.length && /[ \t\r\n]/.test(text.charAt(at))) at++;
  };
  const digit = () => text.charAt(at) >= '0' && text.charAt(at) <= '9';
  function quoted(): boolean {
    at++;
    while (at < text.length) {
      if (text[at] === '"') {
        at++;
        return true;
      }
      if (text.charCodeAt(at) < 32) return false;
      if (text[at] === '\\') {
        at++;
        if (text.charAt(at) === 'u') {
          for (let n = 0; n < 4; n++) if (!/[0-9a-f]/i.test(text.charAt(++at))) return false;
        } else if (!/["\\/bfnrt]/.test(text.charAt(at))) return false;
      }
      at++;
    }
    return false;
  }
  function number(): boolean {
    if (text[at] === '-') at++;
    if (!digit()) return false;
    if (text[at] === '0') at++;
    else while (digit()) at++;
    if (text[at] === '.') {
      at++;
      if (!digit()) return false;
      while (digit()) at++;
    }
    if (text[at] === 'e' || text[at] === 'E') {
      at++;
      if (text.charAt(at) === '+' || text.charAt(at) === '-') at++;
      if (!digit()) return false;
      while (digit()) at++;
    }
    return true;
  }
  while (at < text.length) {
    spaces();
    const token = text.charAt(at);
    if (expect === 'separator') {
      if (token === close.at(-1)) close.pop();
      else if (token === ',' && close.length) expect = close.at(-1) === '}' ? 'key' : 'value';
      else return at;
      at++;
    } else if (expect === 'colon') {
      if (token !== ':') return at;
      expect = 'value';
      at++;
    } else if (expect === 'key') {
      if (token !== '"' || !quoted()) return at;
      expect = 'colon';
    } else if (token === '{' || token === '[') {
      close.push(token === '{' ? '}' : ']');
      at++;
      spaces();
      if (text[at] === close.at(-1)) expect = 'separator';
      else expect = token === '{' ? 'key' : 'value';
    } else {
      if (token === '"') {
        if (!quoted()) return at;
      } else if (token === '-' || digit()) {
        if (!number()) return at;
      } else {
        const literal = token === 't' ? 'true' : token === 'f' ? 'false' : token === 'n' ? 'null' : '';
        if (!literal) return at;
        for (const ch of literal) {
          if (text[at] !== ch) return at;
          at++;
        }
      }
      expect = 'separator';
    }
  }
  return at;
}

type CircuitInput =
  | { readonly ok: true; readonly commands: unknown[] }
  | { readonly ok: false; readonly message: string; readonly location?: JsonLocation };

export function readCircuitInput(text: string): CircuitInput {
  if (text.length > 1048576) return { ok: false, message: '回路 JSON 超过 1 MB，请分批生成。' };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) return { ok: false, message: '无法读取回路 JSON，请检查输入内容。' };
    const location = locate(text, syntaxOffset(text));
    const reason =
      location.start === text.length ? '输入已结束，JSON 尚不完整。' : '此处有语法错误，请检查 JSON 是否完整。';
    return { ok: false, location, message: '第 ' + location.line + ' 行，第 ' + location.column + ' 列。' + reason };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    return { ok: false, message: '根节点 / 必须是仅包含 commands 数组的对象。' };
  const extra = Object.keys(data).find((key) => key !== 'commands');
  if (extra !== undefined)
    return {
      ok: false,
      message: '/' + extra.replaceAll('~', '~0').replaceAll('/', '~1') + ' 是多余字段，顶层只接受 commands。',
    };
  if (!Object.hasOwn(data, 'commands') || !('commands' in data) || !Array.isArray(data.commands))
    return { ok: false, message: '/commands 必须是命令数组。' };
  return { ok: true, commands: data.commands };
}
