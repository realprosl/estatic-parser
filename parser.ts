import { AttributeKind, EdgeRole, NodeKind, attributeKindName, edgeRoleName, nodeKindName, operatorMethodNames } from "../ast/index";
// Bootstrap parser. Tokens are supplied by the caller; no lexer/checker imports.
// An arena owns all nodes. Edges are indices, so recursive ASTs need no cycles.

// Escapa el valor de un literal de tipo. El parser no importa del checker, asi
// que esta copia local mantiene la misma forma canonica que `checker/types`.
export function escapeLiteralValue(value: string): string {
  let result: string = "";
  for (let at: number = 0; at < value.length; at = at + 1) {
    const c: string = value.charAt(at);
    if (c == "\\") result = result + "\\\\";
    else if (c == "|") result = result + "\\p";
    else if (c == "=") result = result + "\\=";
    // Los signos con los que se leen los tipos ("<", ",", "[]"…) van como una letra: nadie los confunde con un tipo.
    else if ("<>()[],&#@".includes(c, 0)) result = result + "\\" + "lgocbdmaht".charAt("<>()[],&#@".indexOf(c, 0));
    else result = result + c;
  }
  return result;
}

// etsc convert (#161): una función o un método sin `: Tipo` de retorno no da
// E1002; queda vacío y el checker lo infiere de sus return.
let inferReturnTypes: boolean = false;
export function setInferReturnTypes(value: boolean): void { inferReturnTypes = value; }
// --infer-returns: una función con cuerpo y sin `: Tipo` se queda sin tipo escrito y lo deduce
// el checker. El cargador lo pone para cada fichero, según el modo de su proyecto o librería.
let deduceReturnTypes: boolean = false;
export function setDeduceReturnTypes(value: boolean): void { deduceReturnTypes = value; }

export class ParserToken {
  kind: string; lexeme: string;
  offset: number; line: number; column: number;
  endOffset: number; endLine: number; endColumn: number;
  constructor(kind: string, lexeme: string, offset: number, line: number, column: number,
              endOffset: number, endLine: number, endColumn: number) {
    this.kind = kind; this.lexeme = lexeme; this.offset = offset; this.line = line; this.column = column;
    this.endOffset = endOffset; this.endLine = endLine; this.endColumn = endColumn;
  }
}
export class AstAttribute {
  name: AttributeKind; value: string;
  constructor(name: AttributeKind, value: string) { this.name = name; this.value = value; }
}
export class AstEdge {
  role: EdgeRole; node: number;
  constructor(role: EdgeRole, node: number) { this.role = role; this.node = node; }
}
export class AstNode {
  kind: NodeKind; start: rc<ParserToken>; end: rc<ParserToken>; analysisStart: number; analysisEnd: number; generatedId: string; generatedStart: rc<ParserToken>; generatedEnd: rc<ParserToken>;
  attributes: AstAttribute[]; edges: AstEdge[];
  constructor(kind: NodeKind, start: rc<ParserToken>, end: rc<ParserToken>) {
    this.kind = kind; this.start = start; this.end = end; this.attributes = []; this.edges = []; this.analysisStart = -1; this.analysisEnd = -1; this.generatedId = ""; this.generatedStart = start; this.generatedEnd = end;
  }
  attr(name: AttributeKind, value: string): void { this.attributes.push(new AstAttribute(name, value)); }
  edge(role: EdgeRole, node: number): void { this.edges.push(new AstEdge(role, node)); }
  get(name: AttributeKind): string {
    for (const field of this.attributes) { if (field.name == name) return field.value; }
    return "";
  }
}
// Los nodos se comparten entre copias del AST: quien cambie uno ya publicado
// trabaja sobre esta copia y la pone en su sitio.
export function copyNode(node: constRef<AstNode>): rc<AstNode> {
  const copy: rc<AstNode> = new AstNode(node.kind, node.start, node.end);
  copy.analysisStart = node.analysisStart; copy.analysisEnd = node.analysisEnd; copy.generatedId = node.generatedId;
  copy.generatedStart = node.generatedStart; copy.generatedEnd = node.generatedEnd; copy.attributes = node.attributes; copy.edges = node.edges;
  return copy;
}
export function nodeBegin(node: constRef<AstNode>): number { return node.analysisStart >= 0 ? node.analysisStart : node.start.offset; }
export function nodeEnd(node: constRef<AstNode>): number { return node.analysisEnd >= 0 ? node.analysisEnd : node.end.endOffset; }
// Datos para el catálogo de mensajes (messages/<idioma>.json): líneas
// "\t nombre=valor" al final del mensaje. Copia local del formato de
// frontend/catalog.ets para que el parser no dependa de nada más.
function catalogArg(name: string, value: string): string { return "\n\t" + name + "=" + value; }
function catalogVariant(variant: string): string { return catalogArg("_variante", variant); }
function tokenArg(name: string, kind: string, lexeme: string): string { return catalogArg(name, "tok:" + kind + ":" + lexeme); }

export class ParserDiagnostic {
  message: string; token: rc<ParserToken>;
  constructor(message: string, token: rc<ParserToken>) { this.message = message; this.token = token; }
}
export class ParseResult {
  root: number; nodes: rc<AstNode>[]; diagnostics: ParserDiagnostic[];
  constructor(root: number, nodes: rc<AstNode>[], diagnostics: ParserDiagnostic[]) {
    this.root = root; this.nodes = nodes; this.diagnostics = diagnostics;
  }
}

function jsonSpace(code: number): boolean { return code == 32 || code == 9 || code == 10 || code == 13; }
function bindingChildOf(node: constRef<AstNode>, role: EdgeRole): number { for (const edge of node.edges) if (edge.role == role) return edge.node; return -1; }
// Orden de dos textos por código de carácter (para las formas de los tipos objeto).
function compareText(a: string, b: string): number {
  const size: number = a.length < b.length ? a.length : b.length;
  for (let at: number = 0; at < size; at = at + 1) { const difference: number = a.charCodeAt(at) - b.charCodeAt(at); if (difference != 0) return difference; }
  return a.length - b.length;
}
export class Parser {
  tokens: rc<ParserToken>[]; current: number; nodes: rc<AstNode>[]; diagnostics: ParserDiagnostic[];
  nesting: number; exhausted: boolean;
  // `const T&` / `const T*`: el `const` inicial espera al primer `&` o `*`
  // del mismo tipo (ver typeSuffix). typeName lo aisla de los tipos anidados.
  constMemory: boolean;
  // Clases abiertas (para `#x in obj`), sentencia de expresión en curso (posición de su primer token) y
  // declaraciones que tienen que ir justo antes de ella.
  classNames: string[]; statementAt: number; hoists: number[];
  // #223: tipos objeto { a: T; b?: U } convertidos en interfaces sintéticas, una
  // por forma (se añaden al final del programa).
  objectTypes: number[]; objectTypeNames: string[]; dynamicSources: rc<ParserToken>[]; importedSources: rc<ParserToken>[];
  // Parámetros de tipo visibles: un tipo objeto que usa T es genérico en T.
  genericNames: string[]; genericConstraints: string[]; readonlyFields: number[]; argumentOwners: number[];
  // #223: parámetros desestructurados ({ a, b = 1 }: T): la declaración del
  // patrón se añade al principio del cuerpo de su función.
  patternOwners: number[]; patternDeclarations: number[];
  // #223: declaraciones extra de un patrón (anidados y resto), antes o después
  // de la sentencia que lo contiene.
  extraOwners: number[]; extraNodes: number[]; extraBefore: boolean[];
  // Resto de array pendiente de la fuente: patrón, nombre del resto y posición.
  restOwners: number[]; restNames: rc<ParserToken>[]; restIndexes: number[];
  // Destinos de asignación de un patrón en for ([k, v] of …) sin const/let.
  assignTargets: number[]; assignNames: string[];
  // Variables visibles con su tipo anotado ("" si no lo tiene), para el resto de
  // objeto sin anotar (const { a, ...resto } = p con p: P). pendingNames/Types son
  // los parámetros que entran en el próximo bloque (el cuerpo de la función).
  scopeNames: string[]; scopeTypes: string[]; pendingNames: string[]; pendingTypes: string[];
  // keyof T: el operando no se lleva el `| U` de detrás (keyof A | B es (keyof A) | B).
  typeOperand: boolean;
  // #227/#228: parámetros del alias que se está leyendo (un `T extends …` sobre uno
  // de ellos se distribuye sobre uniones) y nombres de `infer` visibles.
  aliasParams: string[]; inferCollecting: boolean; inferNames: string[]; inferVisible: string[];
  // #226: la variable de clave de un mapped type ({ [K in …]: … }) se escribe $key$.
  mappedKey: string;
  // #240: dentro del cuerpo de un function* (yield es un operador).
  generatorBody: boolean;
  // Dentro del cuerpo de una función async (que no es un generador).
  asyncBody: boolean;
  // `return valor` vistos en la función en curso (#494).
  valueReturns: number;
  jsonAt: number;
  // Nombres locales importados de "estatic:json": la clase (JSON) y parse.
  jsonClasses: string[]; jsonParsers: string[];
  constructor(tokens: rc<ParserToken>[]) {
    this.classNames = []; this.statementAt = -1; this.hoists = [];
    this.tokens = tokens; this.current = 0; this.nodes = []; this.diagnostics = [];
    this.asyncBody = false; this.nesting = 0; this.exhausted = false; this.constMemory = false; this.objectTypes = []; this.dynamicSources = []; this.importedSources = []; this.readonlyFields = []; this.genericNames = []; this.genericConstraints = []; this.argumentOwners = []; this.objectTypeNames = []; this.patternOwners = []; this.patternDeclarations = []; this.extraOwners = []; this.extraNodes = []; this.extraBefore = []; this.restOwners = []; this.restNames = []; this.restIndexes = []; this.assignTargets = []; this.assignNames = []; this.typeOperand = false; this.aliasParams = []; this.inferCollecting = false; this.inferNames = []; this.inferVisible = []; this.mappedKey = ""; this.generatorBody = false; this.valueReturns = 0; this.scopeNames = []; this.scopeTypes = []; this.pendingNames = []; this.pendingTypes = []; this.jsonAt = 0; this.jsonClasses = []; this.jsonParsers = [];
    if (tokens.length == 0) {
      this.tokens.push(new ParserToken("eof", "", 0, 1, 1, 0, 1, 1));
      this.report("La entrada de tokens necesita un eof final");
    } else if (tokens[tokens.length - 1].kind != "eof") {
      const last: rc<ParserToken> = tokens[tokens.length - 1];
      this.tokens.push(new ParserToken("eof", "", last.endOffset, last.endLine, last.endColumn,
                                      last.endOffset, last.endLine, last.endColumn));
      this.report("La entrada de tokens necesita un eof final");
    }
    for (let i: number = 0; i + 1 < this.tokens.length; i = i + 1) {
      if (this.tokens[i].kind == "eof") {
        this.current = i; this.report("eof solo puede aparecer al final de los tokens"); this.current = 0; break;
      }
    }
    for (let i: number = 0; i < this.tokens.length; i = i + 1) {
      const token: rc<ParserToken> = this.tokens[i];
      if (!this.coordinate(token.offset, 0) || !this.coordinate(token.endOffset, 0)
          || !this.coordinate(token.line, 1) || !this.coordinate(token.endLine, 1)
          || !this.coordinate(token.column, 1) || !this.coordinate(token.endColumn, 1)) {
        this.reportAt(token, "Las coordenadas de tokens deben ser enteros válidos de 32 bits");
      } else if (!this.ordered(token.offset, token.line, token.column, token.endOffset, token.endLine, token.endColumn)) {
        this.reportAt(token, "El span del token tiene posiciones inconsistentes");
      }
      if (token.kind == "eof" && (token.offset != token.endOffset || token.line != token.endLine || token.column != token.endColumn))
        this.reportAt(token, "El token eof debe tener un span vacío");
      if (i > 0) {
        const previous: rc<ParserToken> = this.tokens[i - 1];
        if (!this.ordered(previous.endOffset, previous.endLine, previous.endColumn, token.offset, token.line, token.column))
          this.reportAt(token, "Los tokens deben estar ordenados y no solaparse");
      }
    }
  }
  coordinate(value: number, minimum: number): boolean {
    return value >= minimum && value <= 2147483647 && value % 1 == 0;
  }
  ordered(offset: number, line: number, column: number, endOffset: number, endLine: number, endColumn: number): boolean {
    if (endOffset < offset || endLine < line) return false;
    if (endOffset == offset) return line == endLine && column == endColumn;
    if (endLine == line) return endColumn - column == endOffset - offset;
    return endOffset - offset >= endLine - line;
  }
  peek(ahead: number): rc<ParserToken> { return this.tokens[Math.min(this.current + ahead, this.tokens.length - 1)]; }
  previous(): rc<ParserToken> { return this.tokens[Math.max(0, this.current - 1)]; }
  check(kind: string): boolean { return this.peek(0).kind == kind; }
  take(): rc<ParserToken> {
    const token: rc<ParserToken> = this.peek(0);
    if (!this.check("eof")) this.current = this.current + 1;
    return token;
  }
  accept(kind: string): boolean { if (!this.check(kind)) return false; this.take(); return true; }
  report(message: string): void {
    this.reportAt(this.peek(0), message);
  }
  reportAt(token: rc<ParserToken>, message: string): void {
    if (100 > this.diagnostics.length) this.diagnostics.push(new ParserDiagnostic(message, token));
  }
  // `: Tipo` de retorno obligatorio. Sin él se da un solo error que dice qué
  // falta, en vez de "Se esperaba ':'" seguido de "Se esperaba un tipo".
  returnType(subject: string): string {
    if (this.accept(":")) return this.typeName();
    if (inferReturnTypes) return "";
    this.report(this.missingReturnType(subject)); return "<error>";
  }
  // #494: sin `: Tipo`, una función o un método con cuerpo que no tiene ningún
  // `return valor` devuelve void (Promise<void> si es async). En el resto de
  // casos (devuelve algo, generador, firma sin cuerpo o decorada) se exige.
  inferredReturn(annotation: string, at: rc<ParserToken>, subject: string, isAsync: boolean, allowed: boolean, body: boolean): string {
    if (annotation != "") return annotation;
    if (inferReturnTypes) return "";
    if (allowed && this.valueReturns == 0) return isAsync ? "Promise<void>" : "void";
    if (deduceReturnTypes && body) return "";
    this.reportAt(at, this.missingReturnType(subject)); return "<error>";
  }
  missingReturnType(subject: string): string {
    // subject: "La función 'f'", "La función" o "El método 'm'".
    const quote: number = subject.indexOf("'",0); const name: string = quote < 0 ? "" : subject.slice(quote+1,subject.length-1);
    const variant: string = subject.startsWith("El método") ? catalogVariant("metodo") : (quote < 0 ? catalogVariant("anonima") : "");
    return "E1002: " + subject + " necesita un tipo de retorno: añade ': Tipo' después de los parámetros (por ejemplo ': void' o ': number')" + catalogArg("nombre", name) + variant;
  }
  // Cierre de argumentos de tipo (#194): `Map<string,number>=x` llega como
  // `>=` y `Array<Array<T>>=x` como `>` `>=`; se parte el token y se deja el
  // resto (`=`, `>=`) como siguiente.
  closeAngle(): rc<ParserToken> {
    const token: rc<ParserToken> = this.peek(0);
    if ((token.kind == ">=" || token.kind == ">>=") && token.endOffset > token.offset) {
      const rest: string = token.kind.slice(1, token.kind.length);
      const close: rc<ParserToken> = new ParserToken(">", ">", token.offset, token.line, token.column, token.offset + 1, token.line, token.column + 1);
      this.tokens[this.current] = new ParserToken(rest, rest, token.offset + 1, token.line, token.column + 1, token.endOffset, token.endLine, token.endColumn);
      // #369: `Promise<void>=>` llega como `>=` `>`: el `=` que queda y el `>`
      // contiguo forman la flecha `=>`.
      const next: rc<ParserToken> = this.peek(1);
      if (rest == "=" && next.kind == ">" && next.offset == token.endOffset) {
        this.tokens[this.current] = new ParserToken("=>", "=>", token.offset + 1, token.line, token.column + 1, next.endOffset, next.endLine, next.endColumn);
        for (let at: number = this.current + 1; at + 1 < this.tokens.length; at = at + 1) this.tokens[at] = this.tokens[at + 1];
        this.tokens.pop();
      }
      return close;
    }
    return this.expect(">");
  }
  expect(kind: string): rc<ParserToken> {
    if (this.check(kind)) return this.take();
    const open: string = this.openedHint(kind);
    this.report("E1001: Se esperaba " + this.describeKind(kind) + " y se encontró " + this.found() + this.expectedArg(kind) + this.foundArg() + open);
    return this.peek(0);
  }
  // Al faltar un cierre (`}`, `)`, `]`), señala el delimitador abierto que sigue sin cerrar: suele ser el origen real del error.
  openedHint(kind: string): string {
    if (kind != "}" && kind != ")" && kind != "]") return "";
    let stack: rc<ParserToken>[] = [];
    for (let at: number = 0; at < this.current && at < this.tokens.length; at = at + 1) {
      const token: rc<ParserToken> = this.tokens[at];
      if (token.kind == "{" || token.kind == "(" || token.kind == "[") stack.push(token);
      else if ((token.kind == "}" || token.kind == ")" || token.kind == "]") && stack.length > 0) stack.pop();
    }
    if (stack.length == 0) return "";
    const open: rc<ParserToken> = stack[stack.length - 1];
    if ((open.kind == "{" ? "}" : open.kind == "(" ? ")" : "]") != kind) return "";
    const position: string = numberToString(open.line) + ":" + numberToString(open.column);
    return "\nnota: la '" + open.kind + "' abierta en " + position + " no se ha cerrado" + catalogArg("delimitador",open.kind) + catalogArg("posicion",position) + catalogVariant("abierto");
  }
  // Descripción legible del token actual: "'{'", "el final del fichero", ...
  found(): string {
    const token: rc<ParserToken> = this.peek(0);
    if (token.kind == "eof") return "el final del fichero";
    if (token.kind == "newline") return "un salto de línea";
    if (token.kind == "identifier") return "el identificador '" + token.lexeme + "'";
    if (token.kind == "string") return "un texto";
    if (token.kind == "number") return "el número " + token.lexeme;
    return "'" + token.lexeme + "'";
  }
  // Datos del token para el catálogo de mensajes (driver/diagnostics.ts).
  foundArg(): string { const token: rc<ParserToken> = this.peek(0); return tokenArg("encontrado", token.kind, token.lexeme); }
  expectedArg(kind: string): string { return tokenArg("esperado", ["identifier","string","number"].includes(kind) ? kind + "?" : "lexeme", kind); }
  describeKind(kind: string): string {
    if (kind == "identifier") return "un nombre";
    if (kind == "string") return "un texto entre comillas";
    if (kind == "number") return "un número";
    return "'" + kind + "'";
  }
  enter(): boolean {
    if (this.nesting >= 128) {
      this.report("Límite de anidamiento del parser (128)"); this.exhausted = true;
      this.current = this.tokens.length - 1; return false;
    }
    this.nesting = this.nesting + 1; return true;
  }
  leave(): void { this.nesting = this.nesting - 1; }
  add(kind: NodeKind, start: rc<ParserToken>, end: rc<ParserToken>): number {
    this.nodes.push(new AstNode(kind, start, end)); return this.nodes.length - 1;
  }
  node(cursor: number): rc<AstNode> { return this.nodes[cursor]; }
  attr(cursor: number, name: AttributeKind, value: string): void { this.nodes[cursor].attributes.push(new AstAttribute(name, value)); }
  edge(cursor: number, role: EdgeRole, child: number): void { this.nodes[cursor].edges.push(new AstEdge(role, child)); }
  get(cursor: number, name: AttributeKind): string { return this.nodes[cursor].get(name); }
  setEnd(cursor: number, end: rc<ParserToken>): void { this.nodes[cursor].end = end; }
  setKind(cursor: number, kind: NodeKind): void { this.nodes[cursor].kind = kind; }
  // Una línea que empieza por un operador sigue la expresión de la anterior, como en TypeScript.
  continues(kinds: string[]): boolean {
    let at: number = 0; while (this.peek(at).kind == "newline") at = at + 1;
    if (at == 0 || !kinds.includes(this.peek(at).kind)) return false;
    this.skipNewlines(); return true;
  }
  skipNewlines(): void { while (this.accept("newline")) {} }
  terminator(): rc<ParserToken> {
    if (this.check(";") || this.check("newline")) return this.take();
    // ASI: preserve a physical line break when the token stream omits newlines.
    const previousLine: number = this.previous().endLine;
    const nextLine: number = this.peek(0).line;
    if (previousLine < nextLine) return this.previous();
    if (!this.check("}") && !this.check("eof") && !this.check(",")) this.report("E1003: Falta ';' o un salto de línea al final de la sentencia: se encontró " + this.found() + this.foundArg());
    return this.peek(0);
  }
  parseProgram(): ParseResult {
    const start: rc<ParserToken> = this.peek(0);
    const program: number = this.add(NodeKind.Program, start, start);
    this.skipNewlines();
    if (this.headerAhead()) {
      const header: number = this.add(NodeKind.ModuleHeaderDeclaration, this.peek(0), this.peek(0));
      while (this.headerAhead()) {
        const decorator: number = this.singleDecorator();
        this.edge(header, EdgeRole.Decorators, decorator); this.setEnd(header, this.node(decorator).end);
        this.skipNewlines();
      }
      this.edge(program, EdgeRole.Statements, header);
    }
    while (!this.check("eof")) {
      this.skipNewlines();
      if (this.check("eof")) break;
      if (!this.accept(";")) {
        const before: number = this.current;
        const child: number = this.statement(true);
        this.pushStatement(program, EdgeRole.Statements, child);
        if (this.current == before && !this.check("eof")) { this.report("E1006: No se esperaba " + this.found() + " aquí" + this.foundArg()); this.take(); }
      }
    }
    for (const objectType of this.objectTypes) this.edge(program, EdgeRole.Statements, objectType);
    for (let at: number = 0; at < this.importedSources.length; at = at + 1) {
      const source: rc<ParserToken> = this.importedSources[at]; const local: string = "__import" + numberToString(at);
      const load: number = this.add(NodeKind.ImportDeclaration, source, source); this.attr(load, AttributeKind.Source, source.lexeme);
      const item: number = this.add(NodeKind.ImportSpecifier, source, source); this.attr(item, AttributeKind.Imported, "*"); this.attr(item, AttributeKind.Local, local); this.attr(item, AttributeKind.Form, "namespace");
      this.edge(load, EdgeRole.Specifiers, item); this.edge(program, EdgeRole.Statements, load);
      const shape: number = this.add(NodeKind.InterfaceDeclaration, source, source); this.attr(shape, AttributeKind.Name, "__Module" + local); this.attr(shape, AttributeKind.Form, "module"); this.edge(program, EdgeRole.Statements, shape);
    }
    // #415: cada import("…") carga su módulo desde el principio (el grafo es estático).
    let loaded: string[] = [];
    for (const source of this.dynamicSources) if (!loaded.includes(source.lexeme)) {
      loaded.push(source.lexeme); const load: number = this.add(NodeKind.ImportDeclaration, source, source);
      this.attr(load, AttributeKind.Source, source.lexeme); this.attr(load, AttributeKind.Form, "dynamicLoad"); this.edge(program, EdgeRole.Statements, load);
    }
    if (this.usesGlobal("RegExp")) this.implicitImport(program, "RegExp", "estatic:regexp"); if (this.usesGlobal("Number")) this.implicitImport(program, "Number", "estatic:number");
    for (const name of ["parseInt", "parseFloat", "isNaN", "isFinite", "NaN", "Infinity"]) if (this.usesGlobal(name)) this.implicitImport(program, name, "estatic:number", name);
    if (this.usesMath()) this.implicitImport(program, "Math", "estatic:math");
    if (this.filledArrays()) this.implicitImport(program, "__filled", "estatic:number", "__filled");
    this.conversionCallbacks();
    this.setEnd(program, this.peek(0));
    return new ParseResult(program, this.nodes, this.diagnostics);
  }
  // ¿Declara o importa este fichero algo con ese nombre?
  declares(name: string): boolean {
    for (const item of this.nodes) {
      if (item.get(AttributeKind.Local) == name) return true;
      if (item.get(AttributeKind.Name) == name && ![NodeKind.IdentifierExpression, NodeKind.GenericIdentifierExpression, NodeKind.ClassField, NodeKind.ClassMethod, NodeKind.InterfaceField, NodeKind.InterfaceMethod, NodeKind.NamedArgumentExpression].includes(item.kind)) return true;
    }
    return false;
  }
  // RegExp (y /literales/) y Number.isInteger(…) son globales en JavaScript: el módulo del runtime que
  // los trae se importa solo si el fichero los usa y no los declara. Number(x) no lo necesita.
  usesGlobal(name: string): boolean {
    let used: boolean = false;
    for (let at: number = 0; at < this.tokens.length && !used; at = at + 1) {
      if (this.tokens[at].kind == "regex") { if (name == "RegExp") used = true; continue; }
      if (this.tokens[at].kind != "identifier" || this.tokens[at].lexeme != name || (at > 0 && (this.tokens[at - 1].kind == "." || this.tokens[at - 1].kind == "?."))) continue;
      const next: string = at + 1 < this.tokens.length ? this.tokens[at + 1].kind : ""; if (name == "Number" ? next == "." : next != ":") used = true;
    }
    return used && !this.declares(name);
  }
  // new Array<T>(n).fill(v) y Array(n).fill(v): una lista de n veces v.
  filledArrays(): boolean {
    let found: boolean = false; const count: number = this.nodes.length;
    for (let at: number = 0; at < count; at = at + 1) if (this.nodes[at].kind == NodeKind.MemberCallExpression && this.get(at, AttributeKind.Method) == "fill") {
      let object: number = -1; let values: number[] = []; for (const edge of this.nodes[at].edges) if (edge.role == EdgeRole.Object) object = edge.node; else if (edge.role == EdgeRole.Args) values.push(edge.node);
      if (object < 0 || values.length != 1) continue; const made: rc<AstNode> = this.node(object); const named: string = made.get(AttributeKind.ClassName);
      const written: boolean = made.kind == NodeKind.NewExpression && (named == "Array" || named.startsWith("Array<")); if (!written && !(made.kind == NodeKind.CallExpression && made.get(AttributeKind.Callee) == "Array")) continue;
      let sizes: number[] = []; for (const edge of made.edges) if (edge.role == EdgeRole.Args) sizes.push(edge.node); if (sizes.length != 1) continue;
      const element: string = named.startsWith("Array<") ? named.slice(6, named.length - 1) : made.get(AttributeKind.TypeArgument);
      this.setKind(at, NodeKind.CallExpression); this.nodes[at].attributes = [new AstAttribute(AttributeKind.Callee, "__filled")]; if (element != "") this.attr(at, AttributeKind.TypeArgument, element);
      this.nodes[at].edges = [new AstEdge(EdgeRole.Args, sizes[0]), new AstEdge(EdgeRole.Args, values[0])]; found = true;
    }
    // Array.from({ length: n }, f): el map de una lista de n; lo primero que recibe f no se usa.
    for (let at: number = 0; at < count; at = at + 1) if (this.nodes[at].kind == NodeKind.MemberCallExpression && this.get(at, AttributeKind.Method) == "from") {
      let object: number = -1; let values: number[] = []; for (const edge of this.nodes[at].edges) if (edge.role == EdgeRole.Object) object = edge.node; else if (edge.role == EdgeRole.Args) values.push(edge.node);
      if (object < 0 || values.length != 2 || this.nodes[object].kind != NodeKind.IdentifierExpression || this.get(object, AttributeKind.Name) != "Array" || this.nodes[values[0]].kind != NodeKind.ObjectLiteralExpression) continue;
      let size: number = -1; let fields: number = 0; for (const edge of this.nodes[values[0]].edges) if (edge.role == EdgeRole.Properties) { fields = fields + 1; if (this.get(edge.node, AttributeKind.Key) == "length") for (const inner of this.nodes[edge.node].edges) if (inner.role == EdgeRole.Value) size = inner.node; }
      if (size < 0 || fields != 1) continue; const token: rc<ParserToken> = this.nodes[values[0]].start;
      const zero: number = this.add(NodeKind.LiteralExpression, token, token); this.attr(zero, AttributeKind.LiteralType, "number"); this.attr(zero, AttributeKind.Raw, "0"); this.attr(zero, AttributeKind.Value, "0");
      const list: number = this.add(NodeKind.CallExpression, token, this.nodes[values[0]].end); this.attr(list, AttributeKind.Callee, "__filled"); this.edge(list, EdgeRole.Args, size); this.edge(list, EdgeRole.Args, zero);
      let edges: AstEdge[] = [new AstEdge(EdgeRole.Object, list), new AstEdge(EdgeRole.Args, values[1])]; this.nodes[at].edges = edges;
      let kept: AstAttribute[] = []; for (const own of this.nodes[at].attributes) kept.push(own.name == AttributeKind.Method ? new AstAttribute(AttributeKind.Method, "map") : own); this.nodes[at].attributes = kept; found = true;
    }
    return found;
  }
  // Math.trunc y las demás que no son del núcleo están en estatic:math.
  usesMath(): boolean {
    let found: boolean = false;
    for (const item of this.nodes) if ((item.kind == NodeKind.MemberCallExpression || item.kind == NodeKind.MemberExpression) && !["floor","ceil","round","abs","sqrt","pow","min","max","random","PI","E"].includes(item.kind == NodeKind.MemberExpression ? item.get(AttributeKind.Member) : item.get(AttributeKind.Method))) {
      const object: number = bindingChildOf(item, EdgeRole.Object); if (object >= 0 && this.node(object).kind == NodeKind.IdentifierExpression && this.get(object, AttributeKind.Name) == "Math") found = true;
    }
    return found && !this.declares("Math");
  }
  implicitImport(program: number, name: string, source: string, imported: string = "default"): void {
    const start: rc<ParserToken> = this.node(program).start; const load: number = this.add(NodeKind.ImportDeclaration, start, start); this.attr(load, AttributeKind.Source, source); this.attr(load, AttributeKind.Form, "implicit");
    const item: number = this.add(NodeKind.ImportSpecifier, start, start); this.attr(item, AttributeKind.Imported, imported); this.attr(item, AttributeKind.Local, name); this.attr(item, AttributeKind.Form, imported == "default" ? "default" : "named");
    this.edge(load, EdgeRole.Specifiers, item); this.edge(program, EdgeRole.Statements, load);
  }
  // xs.map(Number), xs.filter(Boolean): el nombre suelto es la flecha (v) => Number(v).
  conversionCallbacks(): void {
    const methods: string[] = ["map","filter","some","every","find","findIndex","findLast","findLastIndex","from"]; const count: number = this.nodes.length;
    for (const name of ["Number","String","Boolean"]) {
      let found: number[] = []; let tested: boolean[] = [];
      for (let at: number = 0; at < count; at = at + 1) if (this.nodes[at].kind == NodeKind.MemberCallExpression && methods.includes(this.get(at, AttributeKind.Method)))
        for (const edge of this.nodes[at].edges) if (edge.role == EdgeRole.Args && this.nodes[edge.node].kind == NodeKind.IdentifierExpression && this.get(edge.node, AttributeKind.Name) == name) { found.push(edge.node); tested.push(!["map","from"].includes(this.get(at, AttributeKind.Method)) && name != "Boolean"); }
      if (found.length == 0 || (this.declares(name) && !this.importsNumber(name))) continue;
      for (let index: number = 0; index < found.length; index = index + 1) {
        const at: number = found[index]; const token: rc<ParserToken> = this.nodes[at].start; const local: string = "__value" + numberToString(at);
        const value: number = this.add(NodeKind.IdentifierExpression, token, token); this.attr(value, AttributeKind.Name, local);
        let call: number = this.add(NodeKind.CallExpression, token, token); this.attr(call, AttributeKind.Callee, name); this.edge(call, EdgeRole.Args, value);
        // filter(Number) se queda con los que no son falsos.
        if (tested[index]) { const truthy: number = this.add(NodeKind.CallExpression, token, token); this.attr(truthy, AttributeKind.Callee, "Boolean"); this.edge(truthy, EdgeRole.Args, call); call = truthy; }
        const param: number = this.add(NodeKind.Parameter, token, token); this.attr(param, AttributeKind.Name, local); this.attr(param, AttributeKind.Type, "");
        let arrow: rc<AstNode> = new AstNode(NodeKind.ArrowFunctionExpression, token, token); arrow.attributes.push(new AstAttribute(AttributeKind.IsAsync, "false"));
        arrow.edges.push(new AstEdge(EdgeRole.Params, param)); arrow.edges.push(new AstEdge(EdgeRole.Body, call)); this.nodes[at] = arrow;
      }
    }
  }
  // import Number from "estatic:number": sigue siendo el Number de JavaScript.
  importsNumber(name: string): boolean {
    for (const item of this.nodes) if (item.kind == NodeKind.ImportDeclaration && item.get(AttributeKind.Source) == "estatic:number") for (const edge of item.edges) if (this.get(edge.node, AttributeKind.Local) == name && this.get(edge.node, AttributeKind.Imported) == "default") return true;
    return false;
  }
  headerAhead(): boolean {
    return this.check("@") && this.peek(1).kind == "identifier" && (this.peek(1).lexeme == "include" || this.peek(1).lexeme == "link");
  }
  singleDecorator(): number {
    const at: rc<ParserToken> = this.expect("@");
    const name: rc<ParserToken> = this.expect("identifier");
    const result: number = this.add(NodeKind.Decorator, at, name); this.attr(result, AttributeKind.Name, name.lexeme);
    if (this.accept("(")) { this.argumentsInto(result, EdgeRole.Args, ")"); this.setEnd(result, this.previous()); }
    return result;
  }
  decorators(): number[] {
    let result: number[] = [];
    while (this.check("@")) { result.push(this.singleDecorator()); this.skipNewlines(); }
    return result;
  }
  prependDecorators(owner: number, decorators: number[]): void {
    if (decorators.length == 0) return;
    let edges: AstEdge[] = [];
    for (const decorator of decorators) edges.push(new AstEdge(EdgeRole.Decorators, decorator));
    for (const edge of this.nodes[owner].edges) edges.push(edge);
    this.nodes[owner].edges = edges;
  }
  statement(topLevel: boolean): number {
    const start: rc<ParserToken> = this.peek(0);
    if (!this.enter()) return this.add(NodeKind.ErrorNode, start, start);
    const mark: number = this.genericNames.length; const result: number = this.statementInner(topLevel); this.dropGenerics(mark);
    this.leave(); return result;
  }
  dropGenerics(mark: number): void { this.genericNames = this.genericNames.slice(0, mark); this.genericConstraints = this.genericConstraints.slice(0, mark); }
  statementInner(topLevel: boolean): number {
    this.skipNewlines();
    const start: rc<ParserToken> = this.peek(0);
    let decorators: number[] = this.decorators();
    const exported: boolean = this.accept("export");
    if (exported) { this.skipNewlines(); for (const decorator of this.decorators()) decorators.push(decorator); }
    if (exported && !topLevel) this.report("'export' solo es válido en el nivel superior");
    let result: number = -1;
    if (this.check("let") || this.check("const") || (this.check("using") && (this.softName(1) || this.peek(1).kind == "[" || this.peek(1).kind == "{"))) result = this.variable(true);
    else if (this.check("function") || (this.check("async") && this.peek(1).kind == "function")) result = this.functionDeclaration(false);
    else if (this.accept("class")) result = this.classDeclaration(this.previous(), false);
    else if (this.abstractClass()) { this.take(); result = this.classDeclaration(this.take(), false); this.attr(result, AttributeKind.Abstract, "true"); }
    else if (this.accept("interface")) result = this.interfaceDeclaration(this.previous());
    else if (this.accept("enum")) result = this.enumDeclaration(this.previous());
    else if (this.check("union") && (this.peek(1).kind == "identifier" || this.peek(1).kind == "<") && this.accept("union")) result = this.unionDeclaration(this.previous());
    else if (this.accept("switch")) result = this.switchStatement(this.previous());
    else if (this.accept("import")) {
      const keyword: rc<ParserToken> = this.previous();
      if (!topLevel) this.reportAt(keyword, "import solo es válido en el nivel superior");
      if (exported) this.reportAt(keyword, "export no puede preceder a import");
      result = this.importDeclaration(keyword);
    } else if (exported && this.accept("default")) result = this.exportDefault(start);
    else if (exported && (this.check("{") || this.check("*") || (this.word("type") && (this.moduleNextKind() == "{" || this.moduleNextKind() == "*")))) {
      const typeOnly: boolean = this.acceptWord("type");
      this.skipNewlines();
      result = this.exportList(start, typeOnly);
    }
    else if (this.check("type") && this.peek(0).lexeme == "type" && this.softName(1) && !["of","as","satisfies"].includes(this.peek(1).kind)) {
      const keyword: rc<ParserToken> = this.take();
      const name: rc<ParserToken> = this.expect("identifier");
      result = this.add(NodeKind.TypeAliasDeclaration, keyword, name); this.attr(result, AttributeKind.Name, name.lexeme);
      this.typeParameters(result, false); this.expect("=");
      let params: string[] = []; for (const edge of this.node(result).edges) if (edge.role == EdgeRole.TypeParameters) params.push(this.get(edge.node, AttributeKind.Name));
      const outerParams: string[] = this.aliasParams; this.aliasParams = params;
      this.attr(result, AttributeKind.Type, this.typeName()); this.aliasParams = outerParams; this.setEnd(result, this.terminator());
    } else if (this.accept("if")) {
      result = this.ifChain(this.previous());
    } else if (this.accept("while")) {
      const keyword: rc<ParserToken> = this.previous(); this.expect("("); const condition: number = this.expression(); this.expect(")");
      const body: number = this.statement(false); result = this.add(NodeKind.WhileStatement, keyword, this.node(body).end);
      this.edge(result, EdgeRole.Condition, condition); this.edge(result, EdgeRole.Body, body);
    } else if (this.check("identifier") && this.peek(0).lexeme == "do" && this.doAhead()) result = this.doStatement(this.take());
    else if (this.accept("for")) result = this.forStatement(this.previous());
    else if (this.accept("{")) result = this.block(this.previous());
    else if (this.check("return") || this.check("break") || this.check("continue") || this.check("delete")) {
      const keyword: rc<ParserToken> = this.take();
      let kind: NodeKind = NodeKind.ReturnStatement;
      if (keyword.kind == "break") kind = NodeKind.BreakStatement;
      else if (keyword.kind == "continue") kind = NodeKind.ContinueStatement;
      else if (keyword.kind == "delete") kind = NodeKind.DeleteStatement;
      result = this.add(kind, keyword, keyword);
      if (keyword.kind == "delete") {
        let target: number = this.expression();
        // delete x.k es delete x["k"].
        if (this.node(target).kind == NodeKind.MemberExpression && this.get(target, AttributeKind.Optional) != "true") {
          const field: number = target; const token: rc<ParserToken> = this.node(field).start; const key: number = this.add(NodeKind.LiteralExpression, token, token); this.attr(key, AttributeKind.LiteralType, "string"); this.attr(key, AttributeKind.Value, this.get(field, AttributeKind.Member)); this.attr(key, AttributeKind.Raw, "\"" + this.get(field, AttributeKind.Member) + "\"");
          target = this.add(NodeKind.IndexExpression, token, this.node(field).end); for (const edge of this.node(field).edges) if (edge.role == EdgeRole.Object) this.edge(target, EdgeRole.Object, edge.node); this.edge(target, EdgeRole.Index, key);
        }
        this.edge(result, EdgeRole.Target, target);
        if (this.node(target).kind != NodeKind.IndexExpression) this.report("delete requiere un acceso por índice o un campo opcional");
      } else if (keyword.kind == "return" && !this.check(";") && !this.check("newline") && !this.check("}") && !this.check("eof")) {
        this.valueReturns = this.valueReturns + 1;
        const value: number = this.expression(); this.edge(result, EdgeRole.Value, value); this.spareAwait(result, value);
      }
      this.setEnd(result, this.terminator());
    } else if (this.check("identifier") && this.peek(0).lexeme == "throw" && !["=",".","newline",";","}","eof"].includes(this.peek(1).kind)) {
      const keyword: rc<ParserToken> = this.take(); result = this.add(NodeKind.ThrowStatement, keyword, keyword);
      this.edge(result, EdgeRole.Value, this.expression()); this.setEnd(result, this.terminator());
    } else if (this.check("identifier") && this.peek(0).lexeme == "try" && this.moduleNextKind() == "{") result = this.tryStatement(this.take());
    else if (this.check("case") || this.check("default")) {
      this.report("case/default requiere un switch"); result = this.add(NodeKind.ErrorNode, start, this.take());
    } else {
      const outerAt: number = this.statementAt; this.statementAt = this.current; const mark: number = this.hoists.length; const value: number = this.expression(); this.statementAt = outerAt;
      if (this.node(value).kind == NodeKind.AssignmentExpression && [NodeKind.ArrayLiteralExpression, NodeKind.ObjectLiteralExpression].includes(this.node(this.bindingOf(value, EdgeRole.Target)).kind)) result = this.unpack(value, this.terminator());
      else { result = this.add(NodeKind.ExpressionStatement, this.node(value).start, this.terminator()); this.edge(result, EdgeRole.Expression, this.statementValue(value)); }
      if (this.hoists.length > mark) {
        const wrapped: number = this.add(NodeKind.BlockStatement, this.node(value).start, this.node(result).end); for (let at: number = mark; at < this.hoists.length; at = at + 1) this.edge(wrapped, EdgeRole.Statements, this.hoists[at]);
        this.hoists = this.hoists.slice(0, mark); this.edge(wrapped, EdgeRole.Statements, result); result = wrapped;
      }
      if (exported || decorators.length > 0) this.report("El modificador necesita una declaración compatible");
    }
    const declarationKind: NodeKind = this.node(result).kind;
    const moduleExport: boolean = declarationKind == NodeKind.ExportDefaultDeclaration || declarationKind == NodeKind.ExportNamedDeclaration || declarationKind == NodeKind.ExportAllDeclaration;
    if (exported && !moduleExport) {
      if (declarationKind != NodeKind.VariableDeclaration && declarationKind != NodeKind.UsingDeclaration && declarationKind != NodeKind.FunctionDeclaration
          && declarationKind != NodeKind.ClassDeclaration && declarationKind != NodeKind.InterfaceDeclaration && declarationKind != NodeKind.TypeAliasDeclaration
          && declarationKind != NodeKind.EnumDeclaration && declarationKind != NodeKind.UnionDeclaration
          && declarationKind != NodeKind.ErrorNode) this.report("export necesita una declaración compatible");
      this.attr(result, AttributeKind.Exported, "true"); for (const item of this.withExtras(result)) if (item != result && declarationKind == NodeKind.VariableDeclaration && this.get(result, AttributeKind.Pattern) == "") this.attr(item, AttributeKind.Exported, "true");
    }
    let decorated: number = result;
    if (declarationKind == NodeKind.ExportDefaultDeclaration) decorated = this.nodes[result].edges[0].node;
    const decoratedKind: NodeKind = this.node(decorated).kind;
    if (decorators.length > 0 && decoratedKind != NodeKind.VariableDeclaration && decoratedKind != NodeKind.FunctionDeclaration && decoratedKind != NodeKind.ClassDeclaration && decoratedKind != NodeKind.InterfaceDeclaration) {
      this.reportAt(start, "Los decoradores requieren una declaración compatible");
    } else this.prependDecorators(decorated, decorators);
    return result;
  }
  // try { … } catch (e) { … } finally { … }. El error llega a la variable del catch como su valor
  // inicial (Form "caught"): así su ámbito y su uso son los de cualquier otra variable.
  tryStatement(keyword: rc<ParserToken>): number {
    const result: number = this.add(NodeKind.TryStatement, keyword, keyword); this.skipNewlines();
    const body: number = this.block(this.expect("{")); this.edge(result, EdgeRole.Body, body); this.setEnd(result, this.node(body).end); let handled: boolean = false;
    if (this.followingWord("catch")) {
      this.skipNewlines(); this.take(); let variable: number = -1; handled = true;
      if (this.accept("(")) {
        const name: rc<ParserToken> = this.nameToken(); variable = this.add(NodeKind.VariableDeclaration, name, name); this.attr(variable, AttributeKind.Name, name.lexeme); this.attr(variable, AttributeKind.Mutable, "true");
        // catch (e: unknown): el tipo escrito no cambia nada, siempre es Error.
        if (this.accept(":")) { if (!["unknown","any","Error"].includes(this.peek(0).lexeme)) this.report("En catch solo vale unknown, any o Error: siempre se recibe un Error"); this.take(); }
        const caught: number = this.add(NodeKind.LiteralExpression, name, name); this.attr(caught, AttributeKind.Form, "caught"); this.attr(caught, AttributeKind.LiteralType, "caught"); this.attr(caught, AttributeKind.Value, "");
        this.edge(variable, EdgeRole.Initializer, caught); this.expect(")");
      }
      this.skipNewlines(); const handler: number = this.block(this.expect("{"));
      if (variable >= 0) { let edges: AstEdge[] = [new AstEdge(EdgeRole.Statements, variable)]; for (const edge of this.nodes[handler].edges) edges.push(edge); this.nodes[handler].edges = edges; }
      this.edge(result, EdgeRole.Handler, handler); this.setEnd(result, this.node(handler).end);
    }
    if (this.followingWord("finally")) {
      this.skipNewlines(); this.take(); this.skipNewlines(); const last: number = this.block(this.expect("{")); this.edge(result, EdgeRole.Finalizer, last); this.setEnd(result, this.node(last).end); handled = true;
    }
    if (!handled) this.reportAt(keyword, "Un try necesita catch o finally");
    return result;
  }
  followingWord(value: string): boolean { let at: number = 0; while (this.peek(at).kind == "newline") at = at + 1; return this.peek(at).kind == "identifier" && this.peek(at).lexeme == value; }
  word(value: string): boolean {
    const token: rc<ParserToken> = this.peek(0);
    return token.lexeme == value && (token.kind == "identifier" || token.kind == "type" || token.kind == value);
  }
  acceptWord(value: string): boolean { if (!this.word(value)) return false; this.take(); return true; }
  moduleNextKind(): string {
    let cursor: number = 1; while (this.peek(cursor).kind == "newline") cursor = cursor + 1;
    return this.peek(cursor).kind;
  }
  moduleName(): rc<ParserToken> {
    if (this.check("identifier") || this.check("default") || this.word("type") || (this.softName(0) && [",","}","newline"].includes(this.peek(1).kind))) return this.take();
    this.report("Se esperaba un nombre de import/export"); return this.peek(0);
  }
  moduleEnd(): rc<ParserToken> {
    const end: rc<ParserToken> = this.previous();
    if (this.accept(";")) return this.previous();
    if (this.accept("newline")) return end;
    if (!this.check("eof") && !this.check("}")) this.report("Se esperaba un terminador después de import/export");
    return end;
  }
  moduleSource(owner: number): void {
    this.skipNewlines();
    if (!this.acceptWord("from")) this.report("Se esperaba 'from' en import/export");
    this.skipNewlines();
    if (this.check("string")) this.attr(owner, AttributeKind.Source, this.take().lexeme);
    else this.report("Se esperaba un literal de módulo después de 'from'");
    // with { type: "json" }: no hace falta, un .json siempre se lee como datos.
    if ((this.word("with") || this.word("assert")) && this.peek(1).kind == "{") { while (!this.check("}") && !this.check("eof")) this.take(); this.expect("}"); }
  }
  fromAfterNewlines(): boolean {
    let cursor: number = 0; while (this.peek(cursor).kind == "newline") cursor = cursor + 1;
    const token: rc<ParserToken> = this.peek(cursor);
    return token.kind == "identifier" && token.lexeme == "from";
  }
  moduleSpecifiers(owner: number, importing: boolean, typeOnly: boolean): void {
    this.expect("{"); this.skipNewlines();
    while (!this.check("}") && !this.check("eof")) {
      const before: number = this.current; const start: rc<ParserToken> = this.peek(0);
      let itemTypeOnly: boolean = typeOnly;
      if (this.word("type") && (this.moduleNextKind() == "identifier" || this.moduleNextKind() == "default")) {
        this.take(); itemTypeOnly = true; this.skipNewlines();
      }
      const name: rc<ParserToken> = this.moduleName(); let alias: rc<ParserToken> = name; let renamed: boolean = false;
      this.skipNewlines();
      if (this.acceptWord("as")) {
        renamed = true; this.skipNewlines(); alias = (importing ? this.expect("identifier") : this.moduleName());
      }
      const specifier: number = this.add(importing ? NodeKind.ImportSpecifier : NodeKind.ExportSpecifier, start, alias);
      if (importing) {
        this.attr(specifier, AttributeKind.Imported, name.lexeme); this.attr(specifier, AttributeKind.Local, alias.lexeme); this.attr(specifier, AttributeKind.Form, "named");
        if (alias.kind != "identifier" && !["satisfies","union","of","as","using"].includes(alias.kind)) this.reportAt(alias, "El nombre local del import necesita un identificador; usa 'as nombre'");
      } else { this.attr(specifier, AttributeKind.Name, name.lexeme); if (renamed) this.attr(specifier, AttributeKind.Alias, alias.lexeme); }
      if (itemTypeOnly) this.attr(specifier, AttributeKind.TypeOnly, "true");
      this.edge(owner, EdgeRole.Specifiers, specifier); this.skipNewlines();
      if (this.current == before) break;
      if (this.check("}")) break;
      if (!this.accept(",")) {
        this.report("Se esperaba ',' o '}' entre nombres de import/export");
        if (this.word("from") || (!this.check("identifier") && !this.check("default") && !this.word("type"))) break;
      }
      this.skipNewlines();
    }
    this.expect("}");
  }
  checkModuleNames(owner: number, importing: boolean): void {
    let names: string[] = [];
    for (const edge of this.nodes[owner].edges) {
      if (edge.role == EdgeRole.Specifiers) {
        const name: string = importing ? this.get(edge.node, AttributeKind.Local) : this.get(edge.node, AttributeKind.Alias);
        const effective: string = name == "" ? this.get(edge.node, AttributeKind.Name) : name;
        if (names.includes(effective)) this.reportAt(this.node(edge.node).start, "Nombre duplicado en la lista de import/export");
        names.push(effective);
      }
    }
  }
  importDeclaration(keyword: rc<ParserToken>): number {
    const result: number = this.add(NodeKind.ImportDeclaration, keyword, keyword); this.skipNewlines();
    if (this.check("string")) {
      this.attr(result, AttributeKind.Source, this.take().lexeme); this.attr(result, AttributeKind.SideEffect, "true");
      this.setEnd(result, this.moduleEnd()); return result;
    }
    if (this.check("(")) {
      this.report("import dinámico no está soportado por este parser"); this.synchronize(); this.setEnd(result, this.previous()); return result;
    }
    const typeOnly: boolean = this.acceptWord("type"); if (typeOnly) this.attr(result, AttributeKind.TypeOnly, "true");
    this.skipNewlines(); let hasDefault: boolean = false; let more: boolean = true;
    if (this.check("identifier")) {
      const local: rc<ParserToken> = this.take(); const item: number = this.add(NodeKind.ImportSpecifier, local, local);
      this.attr(item, AttributeKind.Imported, "default"); this.attr(item, AttributeKind.Local, local.lexeme); this.attr(item, AttributeKind.Form, "default");
      if (typeOnly) this.attr(item, AttributeKind.TypeOnly, "true"); this.edge(result, EdgeRole.Specifiers, item);
      hasDefault = true; this.skipNewlines(); more = this.accept(","); if (more) this.skipNewlines();
    }
    if (more) {
      if (this.accept("*")) {
        const star: rc<ParserToken> = this.previous(); this.skipNewlines();
        if (!this.acceptWord("as")) this.report("Un import '*' requiere 'as nombre'");
        this.skipNewlines(); const local: rc<ParserToken> = this.expect("identifier");
        const item: number = this.add(NodeKind.ImportSpecifier, star, local);
        this.attr(item, AttributeKind.Imported, "*"); this.attr(item, AttributeKind.Local, local.lexeme); this.attr(item, AttributeKind.Form, "namespace");
        if (typeOnly) this.attr(item, AttributeKind.TypeOnly, "true"); this.edge(result, EdgeRole.Specifiers, item);
      } else if (this.check("{")) this.moduleSpecifiers(result, true, typeOnly);
      else this.report("Se esperaba un binding, namespace o lista de nombres en import");
    } else if (!hasDefault) this.report("Se esperaba un nombre local en import");
    this.moduleSource(result); this.checkModuleNames(result, true);
    if (this.get(result, AttributeKind.Source) == "estatic:json") for (const edge of this.node(result).edges) if (edge.role == EdgeRole.Specifiers) {
      const item: rc<AstNode> = this.node(edge.node);
      if (item.get(AttributeKind.Imported) == "default") this.jsonClasses.push(item.get(AttributeKind.Local));
      else if (item.get(AttributeKind.Imported) == "parse") this.jsonParsers.push(item.get(AttributeKind.Local));
    }
    this.setEnd(result, this.moduleEnd()); return result;
  }
  exportList(keyword: rc<ParserToken>, typeOnly: boolean): number {
    const result: number = this.add(this.check("*") ? NodeKind.ExportAllDeclaration : NodeKind.ExportNamedDeclaration, keyword, keyword);
    if (typeOnly) this.attr(result, AttributeKind.TypeOnly, "true");
    if (this.accept("*")) {
      this.skipNewlines(); if (this.acceptWord("as")) { this.skipNewlines(); this.attr(result, AttributeKind.Namespace, this.moduleName().lexeme); }
      this.moduleSource(result);
    } else {
      this.moduleSpecifiers(result, false, typeOnly);
      if (this.fromAfterNewlines()) this.moduleSource(result);
      this.checkModuleNames(result, false);
    }
    this.setEnd(result, this.moduleEnd()); return result;
  }
  exportDefault(keyword: rc<ParserToken>): number {
    const result: number = this.add(NodeKind.ExportDefaultDeclaration, keyword, keyword); this.skipNewlines();
    let declaration: number = -1;
    if (this.check("function") || (this.check("async") && this.peek(1).kind == "function")) declaration = this.functionDeclaration(true);
    else if (this.accept("class")) declaration = this.classDeclaration(this.previous(), true);
    else if (this.abstractClass()) { this.take(); declaration = this.classDeclaration(this.take(), true); this.attr(declaration, AttributeKind.Abstract, "true"); }
    else if (this.check("let") || this.check("const")) declaration = this.variable(true);
    else { declaration = this.expression(); this.terminator(); }
    this.edge(result, EdgeRole.Declaration, declaration); this.setEnd(result, this.node(declaration).end); return result;
  }
  synchronize(): void {
    let depth: number = 0;
    while (!this.check("eof")) {
      if (depth == 0 && (this.check(";") || this.check("newline"))) { this.take(); return; }
      if (this.check("{")) depth = depth + 1;
      if (this.check("}")) { if (depth == 0) return; depth = depth - 1; }
      this.take();
    }
  }
  digitValue(c: string): number {
    if (c == "") return -1;
    const digit: number = "0123456789abcdefABCDEF".indexOf(c, 0);
    return digit >= 16 ? digit - 6 : digit;
  }
  decimalMultiplyAdd(text: string, factor: number, extra: number): string {
    let carry: number = extra; let result: string = "";
    for (let i: number = text.length - 1; i >= 0; i = i - 1) {
      const value: number = (text.charCodeAt(i) - 48) * factor + carry;
      result = "0123456789".charAt(value % 10) + result; carry = Math.floor(value / 10);
    }
    while (carry > 0) { result = "0123456789".charAt(carry % 10) + result; carry = Math.floor(carry / 10); }
    let first: number = 0;
    while (first + 1 < result.length && result.charAt(first) == "0") first = first + 1;
    return result.slice(first, result.length);
  }
  // Canonical decimal text, never a double: enum counters and discriminators
  // preserve precision until a future checker chooses the numeric type.
  numericText(token: rc<ParserToken>): string {
    const text: string = token.lexeme; let radix: number = 10; let begin: number = 0;
    if (text.charAt(0) == "0") {
      const prefix: string = text.charAt(1);
      if (prefix == "x" || prefix == "X") { radix = 16; begin = 2; }
      else if (prefix == "o" || prefix == "O") { radix = 8; begin = 2; }
      else if (prefix == "b" || prefix == "B") { radix = 2; begin = 2; }
    }
    let whole: string = ""; let fraction: string = ""; let point: boolean = false;
    for (let i: number = begin; i < text.length; i = i + 1) {
      const c: string = text.charAt(i);
      if (c == "_") {
        const before: number = this.digitValue(text.charAt(i - 1)); const after: number = this.digitValue(text.charAt(i + 1));
        if (i == begin || before < 0 || before >= radix || after < 0 || after >= radix) { this.reportAt(token, "Separador numérico no válido"); return "0"; }
      } else if (c == "." && radix == 10 && !point && whole != "" && i + 1 < text.length) point = true;
      else {
        const digit: number = this.digitValue(c);
        if (digit < 0 || digit >= radix) { this.reportAt(token, "Literal numérico no válido"); return "0"; }
        if (radix != 10) whole = this.decimalMultiplyAdd(whole == "" ? "0" : whole, radix, digit);
        else if (point) fraction = fraction + c;
        else whole = whole + c;
      }
    }
    if (whole == "" || (point && fraction == "")) { this.reportAt(token, "Literal numérico no válido"); return "0"; }
    let first: number = 0; while (first + 1 < whole.length && whole.charAt(first) == "0") first = first + 1;
    whole = whole.slice(first, whole.length);
    let last: number = fraction.length;
    while (last > 0 && fraction.charAt(last - 1) == "0") last = last - 1;
    return last == 0 ? whole : whole + "." + fraction.slice(0, last);
  }
  incrementDecimal(value: string): string {
    const point: number = value.indexOf(".", 0); const cut: number = point < 0 ? value.length : point;
    const suffix: string = point < 0 ? "" : value.slice(point, value.length);
    return this.decimalMultiplyAdd(value.slice(0, cut), 1, 1) + suffix;
  }
  enumDeclaration(keyword: rc<ParserToken>): number {
    const name: rc<ParserToken> = this.expect("identifier"); const result: number = this.add(NodeKind.EnumDeclaration, keyword, name);
    this.attr(result, AttributeKind.Name, name.lexeme); this.expect("{"); this.skipNewlines();
    let nextValue: string = "0"; let mode: string = ""; let names: string[] = [];
    while (!this.check("}") && !this.check("eof")) {
      const before: number = this.current; const memberName: rc<ParserToken> = this.expect("identifier");
      if (names.includes(memberName.lexeme)) this.reportAt(memberName, "Miembro de enum duplicado");
      names.push(memberName.lexeme);
      const member: number = this.add(NodeKind.EnumMember, memberName, memberName); this.attr(member, AttributeKind.Name, memberName.lexeme);
      let literal: number = -1;
      if (this.accept("=")) {
        const value: rc<ParserToken> = this.peek(0);
        if (this.check("number") || this.check("string")) {
          this.take(); literal = this.add(NodeKind.LiteralExpression, value, value);
          this.attr(literal, AttributeKind.LiteralType, value.kind); const canonical: string = value.kind == "number" ? this.numericText(value) : value.lexeme;
          this.attr(literal, AttributeKind.Value, canonical);
          if (mode != "" && mode != value.kind) this.reportAt(value, "Un enum no puede mezclar miembros numéricos y de cadena");
          mode = value.kind;
          if (value.kind == "number") nextValue = this.incrementDecimal(canonical);
        } else {
          this.report("El valor del miembro de enum debe ser un literal numérico no negativo o de cadena");
          while (!this.check(",") && !this.check("}") && !this.check("newline") && !this.check("eof")) this.take();
        }
      } else {
        if (mode == "string") this.reportAt(memberName, "Un enum de cadena requiere valores explícitos en todos los miembros");
        literal = this.add(NodeKind.LiteralExpression, memberName, memberName); this.attr(literal, AttributeKind.LiteralType, "number");
        this.attr(literal, AttributeKind.Value, nextValue); nextValue = this.incrementDecimal(nextValue);
        if (mode == "") mode = "number";
      }
      if (literal >= 0) { this.edge(member, EdgeRole.Value, literal); this.setEnd(member, this.node(literal).end); }
      this.edge(result, EdgeRole.Members, member); this.skipNewlines();
      if (!this.check("}") && !this.check("eof")) {
        if (!this.accept(",")) this.report("Se esperaba ',' o '}' entre miembros del enum");
        this.skipNewlines();
      }
      if (this.current == before && !this.check("eof")) this.take();
    }
    if (names.length == 0) this.report("El enum debe tener al menos un miembro");
    this.attr(result, AttributeKind.Underlying, mode == "string" ? "string" : "number"); this.setEnd(result, this.expect("}")); return result;
  }
  unionDeclaration(keyword: rc<ParserToken>): number {
    const result: number = this.add(NodeKind.UnionDeclaration, keyword, keyword);
    const beforeName: boolean = this.check("<"); this.typeParameters(result, false);
    const name: rc<ParserToken> = this.expect("identifier"); this.attr(result, AttributeKind.Name, name.lexeme);
    if (beforeName && this.check("<")) this.report("La unión sólo admite una lista de parámetros de tipo");
    this.typeParameters(result, false); this.expect("="); this.skipNewlines();
    let names: string[] = []; let reading: boolean = true;
    while (reading && !this.check("eof")) {
      let variant: number = -1;
      if (this.check("{")) variant = this.objectVariant();
      else if (this.check("identifier")) {
        const token: rc<ParserToken> = this.take(); variant = this.add(NodeKind.UnionVariant, token, token); this.attr(variant, AttributeKind.Name, token.lexeme);
        if (this.accept("(")) { this.attr(variant, AttributeKind.Payload, this.typeName()); this.setEnd(variant, this.expect(")")); }
      } else { this.report("Se esperaba una variante de la unión"); reading = false; }
      if (variant >= 0) {
        const variantName: string = this.get(variant, AttributeKind.Name);
        if (names.includes(variantName)) this.reportAt(this.node(variant).start, "Variante de unión duplicada");
        names.push(variantName); this.edge(result, EdgeRole.Variants, variant);
        if (this.accept("|")) this.skipNewlines(); else reading = false;
      }
    }
    this.setEnd(result, this.terminator()); return result;
  }
  objectVariant(): number {
    const open: rc<ParserToken> = this.expect("{"); this.skipNewlines();
    const field: rc<ParserToken> = this.expect("identifier"); this.expect(":"); const token: rc<ParserToken> = this.peek(0);
    const result: number = this.add(NodeKind.UnionVariant, open, token);
    let value: string = token.lexeme; let literalType: string = token.kind;
    if (this.check("number") || this.check("string") || this.check("true") || this.check("false")) {
      this.take(); if (token.kind == "number") value = this.numericText(token);
      else if (token.kind == "true" || token.kind == "false") literalType = "boolean";
    } else {
      this.report("El discriminador de una object-variant debe ser un literal");
      while (!this.check(";") && !this.check(",") && !this.check("}") && !this.check("eof")) this.take();
    }
    let variantName: string = field.lexeme + "_" + value;
    if (literalType == "string") variantName = value;
    else if (literalType == "boolean" && field.lexeme == "ok") variantName = (value == "true" ? "Ok" : "Err");
    this.attr(result, AttributeKind.Name, variantName);
    const discriminator: number = this.add(NodeKind.Discriminator, field, token);
    this.attr(discriminator, AttributeKind.Field, field.lexeme); this.attr(discriminator, AttributeKind.LiteralType, literalType); this.attr(discriminator, AttributeKind.Value, value);
    this.edge(result, EdgeRole.Discriminator, discriminator);
    let names: string[] = [field.lexeme]; let types: string[] = []; this.skipNewlines();
    while (this.accept(";") || this.accept(",")) {
      this.skipNewlines(); if (this.check("}") || this.check("eof")) break;
      const before: number = this.current; const bindingName: rc<ParserToken> = this.expect("identifier");
      if (names.includes(bindingName.lexeme)) this.reportAt(bindingName, "Binding de variante duplicado");
      names.push(bindingName.lexeme); this.expect(":"); const annotation: string = this.typeName();
      const binding: number = this.add(NodeKind.Binding, bindingName, this.previous());
      this.attr(binding, AttributeKind.Name, bindingName.lexeme); this.attr(binding, AttributeKind.Type, annotation);
      this.edge(result, EdgeRole.Bindings, binding); types.push(annotation); this.skipNewlines();
      if (this.current == before && !this.check("eof")) this.take();
    }
    if (types.length == 1) this.attr(result, AttributeKind.Payload, types[0]);
    else if (types.length > 1) this.attr(result, AttributeKind.Payload, "[" + types.join(",") + "]");
    this.setEnd(result, this.expect("}")); return result;
  }
  switchStatement(keyword: rc<ParserToken>): number {
    const result: number = this.add(NodeKind.SwitchStatement, keyword, keyword);
    this.expect("("); this.edge(result, EdgeRole.Discriminant, this.expression()); this.expect(")"); this.expect("{");
    let hasDefault: boolean = false;
    while (!this.check("}") && !this.check("eof")) {
      this.skipNewlines(); if (this.check("}") || this.check("eof")) break;
      if (this.check("case") || this.check("default")) {
        const token: rc<ParserToken> = this.take(); const clause: number = this.add(token.kind == "case" ? NodeKind.CaseClause : NodeKind.DefaultClause, token, token);
        if (token.kind == "case") {
          if (this.check(":")) { this.report("case necesita una expresión"); this.edge(clause, EdgeRole.Labels, this.add(NodeKind.ErrorNode, this.peek(0), this.peek(0))); }
          else this.edge(clause, EdgeRole.Labels, this.expression());
        } else { if (hasDefault) this.reportAt(token, "Un switch solo puede tener un default"); hasDefault = true; }
        this.setEnd(clause, this.expect(":")); this.skipNewlines();
        while (!this.check("case") && !this.check("default") && !this.check("}") && !this.check("eof")) {
          this.skipNewlines(); if (this.check("case") || this.check("default") || this.check("}") || this.check("eof")) break;
          if (!this.accept(";")) {
            const before: number = this.current; const child: number = this.statement(false); this.pushStatement(clause, EdgeRole.Body, child);
            this.setEnd(clause, this.node(child).end);
            if (this.current == before && !this.check("eof")) { this.report("E1006: No se esperaba " + this.found() + " en el switch\nayuda: cada rama del switch empieza con 'case valor:' o 'default:'" + this.foundArg() + catalogVariant("switch")); this.take(); }
          }
        }
        this.edge(result, EdgeRole.Clauses, clause);
      } else { this.report("Se esperaba case o default en switch"); this.take(); }
    }
    this.setEnd(result, this.expect("}")); return result;
  }
  recoverBinding(close: string): void {
    let nested: string[] = [];
    while (!this.check("eof")) {
      const kind: string = this.peek(0).kind;
      if (kind == ";") return;
      if (nested.length == 0 && (kind == close || kind == "," || kind == "=" || kind == "newline")) return;
      if (kind == "[") nested.push("]");
      else if (kind == "{") nested.push("}");
      else if (kind == "(") nested.push(")");
      else if (kind == "]" || kind == "}" || kind == ")") { if (nested.length == 0) return; nested.pop(); }
      this.take();
    }
  }
  // Un patrón anidado: const <patrón> = <local>, después de su sentencia.
  nestedPattern(owner: number, local: string, start: rc<ParserToken>): void {
    const nested: number = this.add(NodeKind.VariableDeclaration, start, start); this.attr(nested, AttributeKind.Mutable, this.get(owner, AttributeKind.Mutable) == "true" ? "true" : "false");
    this.bindingPattern(nested, this.check("[")); this.setEnd(nested, this.previous());
    const source: number = this.add(NodeKind.IdentifierExpression, start, start); this.attr(source, AttributeKind.Name, local);
    this.edge(nested, EdgeRole.Initializer, source); this.finishPattern(nested);
    this.extraOwners.push(owner); this.extraNodes.push(nested); this.extraBefore.push(false);
  }
  // Con el inicializador ya puesto: el resto de array (fuente.slice(k)). Si la
  // fuente no es una variable, se guarda antes en una (__src<N>).
  finishPattern(owner: number, sourceType: string = ""): void {
    for (let at: number = 0; at < this.restOwners.length; at = at + 1) if (this.restOwners[at] == owner) {
      let initializer: number = -1; for (const edge of this.node(owner).edges) if (edge.role == EdgeRole.Initializer) initializer = edge.node;
      if (initializer < 0) return;
      const token: rc<ParserToken> = this.restNames[at]; let sourceName: string = "";
      const objectRest: boolean = this.restIndexes[at] < 0;
      if (objectRest && sourceType == "" && this.node(initializer).kind == NodeKind.IdentifierExpression) sourceType = this.visibleType(this.get(initializer, AttributeKind.Name));
      if (this.node(initializer).kind == NodeKind.IdentifierExpression) sourceName = this.get(initializer, AttributeKind.Name);
      else {
        sourceName = "__src" + numberToString(owner);
        const holder: number = this.add(NodeKind.VariableDeclaration, this.node(owner).start, this.node(owner).start); this.attr(holder, AttributeKind.Name, sourceName); this.attr(holder, AttributeKind.Mutable, "false");
        this.edge(holder, EdgeRole.Initializer, initializer);
        const reference: number = this.add(NodeKind.IdentifierExpression, token, token); this.attr(reference, AttributeKind.Name, sourceName);
        let edges: AstEdge[] = []; for (const edge of this.nodes[owner].edges) edges.push(edge.role == EdgeRole.Initializer ? new AstEdge(EdgeRole.Initializer, reference) : edge);
        this.nodes[owner].edges = edges;
        this.extraOwners.push(owner); this.extraNodes.push(holder); this.extraBefore.push(true);
      }
      const rest: number = this.add(NodeKind.VariableDeclaration, token, token); this.attr(rest, AttributeKind.Name, token.lexeme); this.attr(rest, AttributeKind.Mutable, this.get(owner, AttributeKind.Mutable) == "true" ? "true" : "false");
      if (objectRest) {
        // resto = { c: fuente.c, … } con los campos que no nombra el patrón; los
        // rellena el binder al expandir el Omit (literal vacío marcado con la fuente).
        let keys: string[] = []; for (const edge of this.node(owner).edges) if (edge.role == EdgeRole.ObjectBindings) keys.push(this.get(edge.node, AttributeKind.Property));
        if (sourceType == "") {
          // Sin el tipo escrito, los campos los pone el checker, que conoce el de la fuente (restLiteral).
          const open: number = this.add(NodeKind.ObjectLiteralExpression, token, token); this.attr(open, AttributeKind.Form, "rest"); this.attr(open, AttributeKind.Raw, keys.join(","));
          this.edge(open, EdgeRole.Operand, this.hiddenName(sourceName, token)); this.edge(rest, EdgeRole.Initializer, open);
          this.extraOwners.push(owner); this.extraNodes.push(rest); this.extraBefore.push(false); continue;
        }
        const derived: string = this.derivedType("Omit", sourceType, keys, token);
        const literal: number = this.add(NodeKind.ObjectLiteralExpression, token, token); this.attr(literal, AttributeKind.Underlying, sourceName); this.attr(literal, AttributeKind.DeclaredType, derived);
        this.attr(rest, AttributeKind.DeclaredType, derived); this.edge(rest, EdgeRole.Initializer, literal);
        this.extraOwners.push(owner); this.extraNodes.push(rest); this.extraBefore.push(false); continue;
      }
      const object: number = this.add(NodeKind.IdentifierExpression, token, token); this.attr(object, AttributeKind.Name, sourceName);
      const call: number = this.add(NodeKind.MemberCallExpression, token, token); this.edge(call, EdgeRole.Object, object); this.attr(call, AttributeKind.Optional, "false"); this.attr(call, AttributeKind.Method, "slice"); this.attr(call, AttributeKind.Form, "rest");
      const index: number = this.add(NodeKind.LiteralExpression, token, token); this.attr(index, AttributeKind.LiteralType, "number"); this.attr(index, AttributeKind.Raw, numberToString(this.restIndexes[at]));
      this.edge(call, EdgeRole.Args, index); this.edge(rest, EdgeRole.Initializer, call);
      this.extraOwners.push(owner); this.extraNodes.push(rest); this.extraBefore.push(false);
    }
  }
  // La sentencia con sus declaraciones extra, en orden.
  withExtras(statement: number): number[] {
    let result: number[] = [];
    for (let at: number = 0; at < this.extraOwners.length; at = at + 1) if (this.extraOwners[at] == statement && this.extraBefore[at]) for (const item of this.withExtras(this.extraNodes[at])) result.push(item);
    result.push(statement);
    for (let at: number = 0; at < this.extraOwners.length; at = at + 1) if (this.extraOwners[at] == statement && !this.extraBefore[at]) for (const item of this.withExtras(this.extraNodes[at])) result.push(item);
    return result;
  }
  pushStatement(container: number, role: EdgeRole, statement: number): void { for (const item of this.withExtras(statement)) this.edge(container, role, item); }
  bindingPattern(owner: number, array: boolean): void {
    this.take(); const close: string = array ? "]" : "}";
    this.attr(owner, AttributeKind.Pattern, array ? "array" : "object"); this.attr(owner, AttributeKind.Name, "");
    let names: string[] = [];
    while (!this.check("eof")) {
      this.skipNewlines(); if (this.check(close)) break;
      // [, b]: un hueco ocupa una posición con un nombre sintético.
      if (array && this.check(",")) {
        const hole: rc<ParserToken> = this.peek(0); const skipped: number = this.add(NodeKind.ArrayBinding, hole, hole);
        this.attr(skipped, AttributeKind.Name, "__hole" + numberToString(skipped)); this.edge(owner, EdgeRole.ArrayBindings, skipped);
        this.take(); continue;
      }
      // [a, ...resto]: el resto es fuente.slice(k), una declaración aparte.
      if (this.accept("...")) {
        const restName: rc<ParserToken> = this.expect("identifier");
        // { a, ...resto }: el resto es un Omit del tipo de la fuente (índice -1).
        if (!array) { this.restOwners.push(owner); this.restNames.push(restName); this.restIndexes.push(-1); }
        else { let count: number = 0; for (const edge of this.node(owner).edges) if (edge.role == EdgeRole.ArrayBindings) count = count + 1; this.restOwners.push(owner); this.restNames.push(restName); this.restIndexes.push(count); }
        this.skipNewlines(); if (!this.check(close)) this.report("El resto tiene que ser el último elemento del patrón");
        break;
      }
      // [[a, b], c] o [{ x }]: un elemento que es a su vez un patrón.
      if (array && (this.check("[") || this.check("{"))) {
        const start: rc<ParserToken> = this.peek(0); const binding: number = this.add(NodeKind.ArrayBinding, start, start);
        const local: string = "__nest" + numberToString(binding); this.attr(binding, AttributeKind.Name, local);
        this.nestedPattern(owner, local, start);
        this.skipNewlines(); if (this.accept("=")) { this.skipNewlines(); this.edge(binding, EdgeRole.DefaultValue, this.expression()); }
        this.setEnd(binding, this.previous()); this.edge(owner, EdgeRole.ArrayBindings, binding);
        this.skipNewlines(); if (this.accept(",")) continue;
        if (!this.check(close)) { this.report("Se esperaba ',' o '" + close + "' en el patrón"); this.recoverBinding(close); if (this.accept(",")) continue; }
        break;
      }
      if (!this.softName(0) && !(!array && this.keywordWord(this.peek(0)) && this.peek(1).kind == ":")) {
        this.report("Se esperaba un identificador en el patrón");
        this.recoverBinding(close); if (this.accept(",")) continue; break;
      }
      const key: rc<ParserToken> = this.take(); let local: rc<ParserToken> = key; let end: rc<ParserToken> = key; let nestedLocal: string = "";
      const binding: number = this.add(array ? NodeKind.ArrayBinding : NodeKind.ObjectBinding, key, key);
      if (!array) this.attr(binding, AttributeKind.Property, key.lexeme);
      this.skipNewlines();
      if (this.accept(":")) {
        this.skipNewlines();
        // { dir: { ciudad } } o { xs: [a, b] }: patrón anidado, como en TypeScript.
        if (!array && (this.check("{") || this.check("["))) {
          nestedLocal = "__nest" + numberToString(binding); this.nestedPattern(owner, nestedLocal, this.peek(0)); end = this.previous();
        } else if (!array && this.softName(0) && (!this.check("type") || this.word("type"))) {
          local = this.take(); end = local; this.skipNewlines();
          if (this.accept(":")) { this.skipNewlines(); this.attr(binding, AttributeKind.DeclaredType, this.typeName()); end = this.previous(); }
        } else { this.attr(binding, AttributeKind.DeclaredType, this.typeName()); end = this.previous(); }
      }
      const localName: string = nestedLocal != "" ? nestedLocal : local.lexeme;
      this.attr(binding, AttributeKind.Name, localName);
      if (names.includes(localName)) this.reportAt(local, "Binding duplicado '" + localName + "'");
      names.push(localName); this.skipNewlines();
      if (this.accept("=")) { this.skipNewlines(); this.edge(binding, EdgeRole.DefaultValue, this.expression()); end = this.previous(); }
      this.setEnd(binding, end); this.edge(owner, array ? EdgeRole.ArrayBindings : EdgeRole.ObjectBindings, binding);
      this.skipNewlines(); if (this.accept(",")) continue;
      if (!this.check(close)) {
        this.report("Se esperaba ',' o '" + close + "' en el patrón"); this.recoverBinding(close);
        if (this.accept(",")) continue;
      }
      break;
    }
    this.expect(close);
  }
  // Comprueba que un destino de asignación (for x of …, [a, obj.b] of …) sea asignable.
  validAssignTarget(target: number): boolean {
    const kind: NodeKind = this.node(target).kind;
    if (kind == NodeKind.ErrorNode) return false;
    if (kind == NodeKind.UnaryExpression && this.get(target, AttributeKind.Operator) == "value!") {
      this.reportAt(this.node(target).start, "E1007: No se asigna a un valor con '!': quita el '!'");
      return false;
    }
    if (kind != NodeKind.IdentifierExpression && kind != NodeKind.MemberExpression && kind != NodeKind.IndexExpression) {
      this.reportAt(this.node(target).start, "E1007: El lado izquierdo de una asignación debe ser una variable, un campo o un índice");
      return false;
    }
    return true;
  }
  // Un patrón anidado dentro de una asignación con patrón: const <patrón> = <local>.
  nestedAssignPattern(owner: number, local: string, start: rc<ParserToken>): void {
    const nested: number = this.add(NodeKind.VariableDeclaration, start, start);
    this.attr(nested, AttributeKind.Mutable, "false");
    this.assignPattern(nested, this.check("["));
    this.setEnd(nested, this.previous());
    const source: number = this.add(NodeKind.IdentifierExpression, start, start);
    this.attr(source, AttributeKind.Name, local);
    this.edge(nested, EdgeRole.Initializer, source);
    this.finishPattern(nested);
    this.extraOwners.push(owner); this.extraNodes.push(nested); this.extraBefore.push(false);
  }
  // Patrón de asignación ([k, v], { a, b: obj.x = 1 }) para for (…) of/in sin const/let:
  // declara bindings sintéticos (__asgN) y guarda los destinos para asignar después.
  assignPattern(owner: number, array: boolean): void {
    if (!this.enter()) { this.take(); return; }
    this.take(); const close: string = array ? "]" : "}";
    this.attr(owner, AttributeKind.Pattern, array ? "array" : "object"); this.attr(owner, AttributeKind.Name, "");
    while (!this.check("eof")) {
      this.skipNewlines(); if (this.check(close)) break;
      // [, b]: un hueco ocupa una posición con un nombre sintético.
      if (array && this.check(",")) {
        const hole: rc<ParserToken> = this.peek(0); const skipped: number = this.add(NodeKind.ArrayBinding, hole, hole);
        this.attr(skipped, AttributeKind.Name, "__hole" + numberToString(skipped)); this.edge(owner, EdgeRole.ArrayBindings, skipped);
        this.take(); continue;
      }
      // [a, ...resto] o { a, ...resto }: el resto se guarda en __asgN y luego se asigna al destino.
      if (this.accept("...")) {
        const dots: rc<ParserToken> = this.previous();
        const target: number = this.postfix();
        if (this.validAssignTarget(target)) {
          const restName: string = "__asg" + numberToString(target);
          const restToken: rc<ParserToken> = new ParserToken("identifier", restName, dots.offset, dots.line, dots.column, dots.endOffset, dots.endLine, dots.endColumn);
          if (!array) { this.restOwners.push(owner); this.restNames.push(restToken); this.restIndexes.push(-1); }
          else { let count: number = 0; for (const edge of this.node(owner).edges) if (edge.role == EdgeRole.ArrayBindings) count = count + 1; this.restOwners.push(owner); this.restNames.push(restToken); this.restIndexes.push(count); }
          this.assignTargets.push(target); this.assignNames.push(restName);
        }
        this.skipNewlines(); if (!this.check(close)) this.report("El resto tiene que ser el último elemento del patrón");
        break;
      }
      // [[a, b], c] o [{ x }]: un elemento que es a su vez un patrón de asignación.
      if (array && (this.check("[") || this.check("{"))) {
        const start: rc<ParserToken> = this.peek(0); const binding: number = this.add(NodeKind.ArrayBinding, start, start);
        const local: string = "__nest" + numberToString(binding); this.attr(binding, AttributeKind.Name, local);
        this.nestedAssignPattern(owner, local, start);
        this.skipNewlines(); if (this.accept("=")) { this.skipNewlines(); this.edge(binding, EdgeRole.DefaultValue, this.expression()); }
        this.setEnd(binding, this.previous()); this.edge(owner, EdgeRole.ArrayBindings, binding);
        this.skipNewlines(); if (this.accept(",")) continue;
        if (!this.check(close)) { this.report("Se esperaba ',' o '" + close + "' en el patrón"); this.recoverBinding(close); if (this.accept(",")) continue; }
        break;
      }
      if (array) {
        const start: rc<ParserToken> = this.peek(0);
        const target: number = this.postfix();
        const binding: number = this.add(NodeKind.ArrayBinding, start, this.node(target).end);
        const localName: string = "__asg" + numberToString(binding);
        this.attr(binding, AttributeKind.Name, localName);
        if (this.validAssignTarget(target)) { this.assignTargets.push(target); this.assignNames.push(localName); }
        let end: rc<ParserToken> = this.node(target).end;
        this.skipNewlines();
        if (this.accept("=")) { this.skipNewlines(); this.edge(binding, EdgeRole.DefaultValue, this.expression()); end = this.previous(); }
        this.setEnd(binding, end); this.edge(owner, EdgeRole.ArrayBindings, binding);
        this.skipNewlines(); if (this.accept(",")) continue;
        if (!this.check(close)) { this.report("Se esperaba ',' o '" + close + "' en el patrón"); this.recoverBinding(close); if (this.accept(",")) continue; }
        break;
      }
      // Patrón de objeto: { a }, { a = 1 }, { a: x }, { a: obj.x = 1 }, { "k": x }, { a: [b, c] }, { a: { b } }
      const quoted: boolean = this.check("string") && this.peek(1).kind == ":";
      if (!quoted && !this.softName(0) && !(this.keywordWord(this.peek(0)) && this.peek(1).kind == ":")) {
        this.report("Se esperaba un identificador en el patrón");
        this.recoverBinding(close); if (this.accept(",")) continue; break;
      }
      const key: rc<ParserToken> = this.take();
      const binding: number = this.add(NodeKind.ObjectBinding, key, key);
      this.attr(binding, AttributeKind.Property, key.lexeme);
      let end: rc<ParserToken> = key;
      this.skipNewlines();
      if (this.accept(":")) {
        this.skipNewlines();
        if (this.check("{") || this.check("[")) {
          const nestedLocal: string = "__nest" + numberToString(binding);
          this.attr(binding, AttributeKind.Name, nestedLocal);
          this.nestedAssignPattern(owner, nestedLocal, this.peek(0));
          end = this.previous();
        } else {
          const target: number = this.postfix();
          const localName: string = "__asg" + numberToString(binding);
          this.attr(binding, AttributeKind.Name, localName);
          if (this.validAssignTarget(target)) { this.assignTargets.push(target); this.assignNames.push(localName); }
          end = this.node(target).end;
        }
      } else {
        const target: number = this.add(NodeKind.IdentifierExpression, key, key);
        this.attr(target, AttributeKind.Name, key.lexeme);
        const localName: string = "__asg" + numberToString(binding);
        this.attr(binding, AttributeKind.Name, localName);
        this.assignTargets.push(target); this.assignNames.push(localName);
      }
      this.skipNewlines();
      if (this.accept("=")) { this.skipNewlines(); this.edge(binding, EdgeRole.DefaultValue, this.expression()); end = this.previous(); }
      this.setEnd(binding, end); this.edge(owner, EdgeRole.ObjectBindings, binding);
      this.skipNewlines(); if (this.accept(",")) continue;
      if (!this.check(close)) {
        this.report("Se esperaba ',' o '" + close + "' en el patrón"); this.recoverBinding(close);
        if (this.accept(",")) continue;
      }
      break;
    }
    this.expect(close);
    this.leave();
  }
  variable(terminated: boolean): number {
    if (!this.check("using") && (this.peek(1).kind == "[" || this.peek(1).kind == "{")) {
      const keyword: rc<ParserToken> = this.take(); const result: number = this.add(NodeKind.VariableDeclaration, keyword, keyword);
      this.attr(result, AttributeKind.Mutable, keyword.kind == "let" ? "true" : "false");
      this.bindingPattern(result, this.check("["));
      if (this.accept(":")) this.attr(result, AttributeKind.DeclaredType, this.typeName());
      this.expect("="); if (this.check("newline") && !["}","eof",";"].includes(this.moduleNextKind())) this.skipNewlines();
      if (this.check(";") || this.check("newline") || this.check("}") || this.check("eof")) {
        this.report("El destructuring necesita un inicializador");
        const missing: number = this.add(NodeKind.ErrorNode, this.peek(0), this.peek(0)); this.edge(result, EdgeRole.Initializer, missing);
      } else this.edge(result, EdgeRole.Initializer, this.expression());
      this.finishPattern(result, this.get(result, AttributeKind.DeclaredType));
      this.setEnd(result, terminated ? this.terminator() : this.previous()); return result;
    }
    const keyword: rc<ParserToken> = this.take(); const name: rc<ParserToken> = this.nameToken();
    // #415: const m = await import("./x") es un import * as m local (el módulo se carga al principio).
    if (keyword.kind == "const" && this.check("=") && this.peek(1).kind == "await" && this.peek(2).kind == "import" && this.peek(3).kind == "(" && this.peek(4).kind == "string" && this.peek(5).kind == ")") {
      this.take(); this.take(); this.take(); this.take(); const source: rc<ParserToken> = this.take(); this.take();
      const declaration: number = this.add(NodeKind.ImportDeclaration, keyword, source); this.attr(declaration, AttributeKind.Source, source.lexeme); this.attr(declaration, AttributeKind.Form, "dynamic");
      const item: number = this.add(NodeKind.ImportSpecifier, name, name);
      this.attr(item, AttributeKind.Imported, "*"); this.attr(item, AttributeKind.Local, name.lexeme); this.attr(item, AttributeKind.Form, "namespace"); this.edge(declaration, EdgeRole.Specifiers, item);
      this.dynamicSources.push(source); this.setEnd(declaration, terminated ? this.terminator() : this.previous()); return declaration;
    }
    if (keyword.kind == "const" && this.check("=") && this.genericArrowAhead(1)) { this.take(); const made: number = this.genericArrow(keyword, name); this.setEnd(made, terminated ? this.terminator() : this.previous()); return made; }
    const kind: NodeKind = keyword.kind == "using" ? NodeKind.UsingDeclaration : NodeKind.VariableDeclaration;
    const result: number = this.add(kind, keyword, name); this.attr(result, AttributeKind.Name, name.lexeme);
    if (kind == NodeKind.VariableDeclaration) this.attr(result, AttributeKind.Mutable, keyword.kind == "let" ? "true" : "false");
    const typed: boolean = this.accept(":"); if (typed) this.attr(result, AttributeKind.DeclaredType, this.typeName());
    this.scopeNames.push(name.lexeme); this.scopeTypes.push(typed ? this.get(result, AttributeKind.DeclaredType) : "");
    // `let x: T | undefined;` empieza sin valor (el checker exige que T admita undefined).
    if (typed && kind == NodeKind.VariableDeclaration && keyword.kind == "let" && !this.check("=")) { this.moreVariables(result, keyword); this.setEnd(result, terminated ? this.terminator() : this.previous()); return result; }
    this.expect("="); this.skipNewlines(); this.edge(result, EdgeRole.Initializer, this.expression()); this.moreVariables(result, keyword);
    this.setEnd(result, terminated ? this.terminator() : this.previous()); return result;
  }
  // let a = 1, b = 2: cada una es una declaración, detrás de la primera.
  moreVariables(first: number, keyword: rc<ParserToken>): void {
    if (keyword.kind == "using" || !this.check(",")) return;
    this.take(); this.skipNewlines(); this.current = this.current - 1; const at: rc<ParserToken> = this.tokens[this.current];
    // variable() empieza por la palabra clave: se repite en el sitio de la coma.
    this.tokens[this.current] = new ParserToken(keyword.kind, keyword.lexeme, at.offset, at.line, at.column, at.endOffset, at.endLine, at.endColumn);
    const next: number = this.variable(false); this.extraOwners.push(first); this.extraNodes.push(next); this.extraBefore.push(false);
  }
  // <T>(x: T) => … o async <T>(…) => …, a partir de peek(at). <T>(x) sin flecha es una conversión.
  genericArrowAhead(at: number): boolean {
    let cursor: number = at; while (this.peek(cursor).kind == "newline") cursor = cursor + 1;
    if (this.peek(cursor).kind == "async") cursor = cursor + 1; if (this.peek(cursor).kind != "<") return false;
    let depth: number = 0;
    while (this.peek(cursor).kind != "eof") { const kind: string = this.peek(cursor).kind; if (kind == "<") depth = depth + 1; else if (kind == ">") { depth = depth - 1; if (depth == 0) break; } cursor = cursor + 1; }
    cursor = cursor + 1; if (this.peek(cursor).kind != "(") return false; depth = 0;
    while (this.peek(cursor).kind != "eof") { const kind: string = this.peek(cursor).kind; if (kind == "(") depth = depth + 1; else if (kind == ")") { depth = depth - 1; if (depth == 0) break; } cursor = cursor + 1; }
    return ["=>",":"].includes(this.peek(cursor + 1).kind);
  }
  // const f = <T>(x: T) => …: la función genérica f.
  genericArrow(keyword: rc<ParserToken>, name: rc<ParserToken>): number {
    this.skipNewlines(); const isAsync: boolean = this.accept("async"); const mark: number = this.genericNames.length;
    const result: number = this.add(NodeKind.FunctionDeclaration, keyword, name); this.attr(result, AttributeKind.Name, name.lexeme); this.attr(result, AttributeKind.Async, isAsync ? "true" : "false");
    this.typeParameters(result, true); this.parametersInto(result, false, false); let annotation: string = ""; if (this.accept(":")) annotation = this.typeName();
    const at: rc<ParserToken> = this.peek(0); this.expect("=>"); this.skipNewlines(); const slot: number = this.nodes[result].attributes.length; this.attr(result, AttributeKind.ReturnType, annotation);
    const outerReturns: number = this.valueReturns; this.valueReturns = 0; const outerGenerator: boolean = this.generatorBody; this.generatorBody = false; const outerAsync: boolean = this.asyncBody; this.asyncBody = isAsync; let body: number = -1;
    if (this.accept("{")) body = this.block(this.previous());
    else {
      const value: number = this.expression(); this.pendingNames = []; this.pendingTypes = []; this.valueReturns = 1; body = this.add(NodeKind.BlockStatement, this.node(value).start, this.node(value).end);
      const given: number = this.add(NodeKind.ReturnStatement, this.node(value).start, this.node(value).end); this.edge(given, EdgeRole.Value, value); this.spareAwait(given, value); this.edge(body, EdgeRole.Statements, given);
    }
    body = this.withPatterns(result, body); this.generatorBody = outerGenerator; this.asyncBody = outerAsync;
    const inferred: string = this.inferredReturn(annotation, at, "La función '" + name.lexeme + "'", isAsync, true, true); this.nodes[result].attributes[slot] = new AstAttribute(AttributeKind.ReturnType, inferred);
    this.valueReturns = outerReturns; this.dropGenerics(mark); this.edge(result, EdgeRole.Body, body); return result;
  }
  block(open: rc<ParserToken>): number {
    const result: number = this.add(NodeKind.BlockStatement, open, open);
    const mark: number = this.scopeNames.length;
    for (let at: number = 0; at < this.pendingNames.length; at = at + 1) { this.scopeNames.push(this.pendingNames[at]); this.scopeTypes.push(this.pendingTypes[at]); }
    this.pendingNames = []; this.pendingTypes = [];
    while (!this.check("}") && !this.check("eof")) {
      this.skipNewlines();
      if (this.check("}") || this.check("eof")) break;
      if (!this.accept(";")) {
        const before: number = this.current; this.pushStatement(result, EdgeRole.Statements, this.statement(false));
        if (this.current == before && !this.check("eof")) { this.report("E1006: No se esperaba " + this.found() + " dentro del bloque" + this.foundArg() + catalogVariant("bloque")); this.take(); }
      }
    }
    this.scopeNames = this.scopeNames.slice(0, mark); this.scopeTypes = this.scopeTypes.slice(0, mark);
    this.setEnd(result, this.expect("}")); return result;
  }
  // Tipo anotado de la variable visible con ese nombre ("" si no hay o no lo tiene).
  visibleType(name: string): string {
    for (let at: number = this.scopeNames.length - 1; at >= 0; at = at - 1) if (this.scopeNames[at] == name) return this.scopeTypes[at];
    return "";
  }
  parametersInto(owner: number, arrow: boolean, properties: boolean): void {
    this.expect("("); this.pendingNames = []; this.pendingTypes = [];
    while (!this.check(")") && !this.check("eof")) {
      const before: number = this.current;
      const start: rc<ParserToken> = this.peek(0);
      const variadic: boolean = this.accept("...");
      let access: string = ""; let isReadonly: boolean = false;
      while ((this.check("public") || this.check("private") || this.check("protected") || this.check("readonly")) && (this.softName(1) || this.peek(1).kind == "{" || this.peek(1).kind == "[")) {
        const modifier: rc<ParserToken> = this.take();
        if (modifier.kind == "readonly") {
          if (isReadonly) this.reportAt(modifier, "Modificador readonly duplicado");
          isReadonly = true;
        } else {
          if (access != "") this.reportAt(modifier, "Modificador de acceso duplicado o incompatible");
          else access = modifier.lexeme;
          if (isReadonly) this.reportAt(modifier, "El modificador de acceso debe preceder a readonly");
        }
      }
      const property: boolean = access != "" || isReadonly;
      if (property && !properties) this.reportAt(start, "Las propiedades de parámetro solo se permiten en constructores de instancia");
      if (property && variadic) this.reportAt(start, "Una propiedad de parámetro no puede ser variádica");
      let pattern: number = -1; let parameterName: string = "";
      if (!variadic && !property && (this.check("{") || this.check("["))) {
        // { nombre, edad = 18 }: T → parámetro __arg<N> y const { ... } = __arg<N> en el cuerpo.
        pattern = this.add(NodeKind.VariableDeclaration, start, start); this.attr(pattern, AttributeKind.Mutable, "false");
        this.bindingPattern(pattern, this.check("[")); this.setEnd(pattern, this.previous());
        parameterName = "__arg" + numberToString(pattern);
      } else parameterName = this.nameToken().lexeme;
      const optional: boolean = this.accept("?");
      let annotation: string = ""; const typed: boolean = this.check(":");
      // (x) => …: el tipo sale de donde se usa la función; (x = 3), de su valor por defecto.
      const inferred: boolean = !this.check(":") && (arrow || (pattern < 0 && this.check("=")));
      if (inferred) annotation = "";
      else if (pattern >= 0 && !this.check(":")) annotation = this.patternType(pattern);
      else { this.expect(":"); annotation = this.typeName(); }
      if (arrow && optional && typed) annotation = (annotation.includes("=>") ? "(" + annotation + ")" : annotation) + " | undefined";
      const param: number = this.add(NodeKind.Parameter, start, this.previous());
      this.attr(param, AttributeKind.Name, parameterName); this.attr(param, AttributeKind.Type, annotation);
      this.pendingNames.push(parameterName); this.pendingTypes.push(optional || variadic ? "" : annotation);
      if (pattern >= 0) {
        const source: number = this.add(NodeKind.IdentifierExpression, start, start); this.attr(source, AttributeKind.Name, parameterName);
        this.edge(pattern, EdgeRole.Initializer, source); this.finishPattern(pattern, annotation); this.patternOwners.push(owner); this.patternDeclarations.push(pattern);
      }
      if (access != "") this.attr(param, AttributeKind.Access, access);
      if (isReadonly) this.attr(param, AttributeKind.Readonly, "true");
      if (property && properties) this.attr(param, AttributeKind.ParameterProperty, "true");
      if (arrow && variadic) this.attr(param, AttributeKind.Variadic, "true");
      if (!arrow) { this.attr(param, AttributeKind.Variadic, variadic ? "true" : "false"); this.attr(param, AttributeKind.Optional, optional ? "true" : "false"); } else if (variadic) this.attr(param, AttributeKind.Variadic, "true");
      if (this.accept("=")) {
        if (this.check(",") || this.check(")") || this.check("eof")) {
          this.report("Se esperaba un valor por defecto del parámetro");
          const missing: number = this.add(NodeKind.ErrorNode, this.peek(0), this.peek(0)); this.edge(param, EdgeRole.DefaultValue, missing);
        } else {
          const value: number = this.expression();
          // (a, b = 1) => …: b puede faltar al llamarla, también si la flecha se guarda en una variable. Es un
          // parámetro T | undefined y, en el cuerpo, let b = <parámetro> ?? 1. Con null, ?? no distinguiría los dos vacíos.
          if (arrow && !variadic && !containsWord(annotation, "null")) {
            const inner: string = annotation == "" ? "$valueof$" + numberToString(value) : annotation; const slotName: string = pattern >= 0 ? parameterName : "__arg" + numberToString(param);
            for (let at: number = 0; at < this.nodes[param].attributes.length; at = at + 1) {
              if (this.nodes[param].attributes[at].name == AttributeKind.Type) this.nodes[param].attributes[at].value = (inner.includes("=>") ? "(" + inner + ")" : inner) + " | undefined";
              if (this.nodes[param].attributes[at].name == AttributeKind.Name) this.nodes[param].attributes[at].value = slotName;
            }
            const either: number = this.add(NodeKind.BinaryExpression, start, this.node(value).end); this.attr(either, AttributeKind.Operator, "??"); this.edge(either, EdgeRole.Left, this.hiddenName(slotName, start)); this.edge(either, EdgeRole.Right, value);
            if (pattern >= 0) { let edges: AstEdge[] = []; for (const edge of this.nodes[pattern].edges) edges.push(edge.role == EdgeRole.Initializer ? new AstEdge(EdgeRole.Initializer, either) : edge); this.nodes[pattern].edges = edges; }
            else {
              const local: number = this.add(NodeKind.VariableDeclaration, start, this.node(value).end); this.attr(local, AttributeKind.Name, parameterName); this.attr(local, AttributeKind.Mutable, "true"); if (annotation != "") this.attr(local, AttributeKind.DeclaredType, annotation);
              this.edge(local, EdgeRole.Initializer, either); this.patternOwners.push(owner); this.patternDeclarations.push(local);
            }
            this.setEnd(param, this.previous()); this.edge(owner, EdgeRole.Params, param); if (!this.accept(",")) break; continue;
          }
          this.edge(param, EdgeRole.DefaultValue, value);
          if (inferred && pattern < 0) for (let at: number = 0; at < this.nodes[param].attributes.length; at = at + 1) if (this.nodes[param].attributes[at].name == AttributeKind.Type) this.nodes[param].attributes[at].value = "$valueof$" + numberToString(value);
        }
      }
      this.setEnd(param, this.previous());
      this.edge(owner, EdgeRole.Params, param);
      if (this.current == before || !this.accept(",")) break;
    }
    this.expect(")");
  }
  // #273: JSON.parse("texto constante") sin <T>: el tipo sale del propio texto
  // (los objetos son tipos objeto con nombre por forma) y la llamada pasa a ser
  // JSON.parse<Tipo>(texto). El checker comprueba el texto al compilar.
  jsonParseType(call: number, object: number, member: rc<ParserToken>): void {
    if (this.get(call, AttributeKind.TypeArgument) != "") return;
    if (object >= 0 && (member.lexeme != "parse" || this.node(object).kind != NodeKind.IdentifierExpression || !this.jsonClasses.includes(this.get(object, AttributeKind.Name)))) return;
    if (object < 0 && !this.jsonParsers.includes(member.lexeme)) return;
    let args: number[] = []; for (const edge of this.node(call).edges) if (edge.role == EdgeRole.Args) args.push(edge.node);
    if (args.length != 1 || this.node(args[0]).kind != NodeKind.LiteralExpression || this.get(args[0], AttributeKind.LiteralType) != "string") return;
    const text: string = this.get(args[0], AttributeKind.Value); this.jsonAt = 0;
    const inferred: string = this.jsonType(text, member);
    while (this.jsonAt < text.length && jsonSpace(text.charCodeAt(this.jsonAt))) this.jsonAt = this.jsonAt + 1;
    if (inferred == "" || this.jsonAt != text.length) { this.reportAt(this.node(args[0]).start, "JSON no válido en JSON.parse (posición " + numberToString(this.jsonAt) + ")"); return; }
    this.attr(call, AttributeKind.TypeArgument, inferred);
  }
  jsonType(text: string, token: rc<ParserToken>): string {
    while (this.jsonAt < text.length && jsonSpace(text.charCodeAt(this.jsonAt))) this.jsonAt = this.jsonAt + 1;
    if (this.jsonAt >= text.length) return "";
    const c: string = text.charAt(this.jsonAt);
    if (c == "\"") { if (this.jsonString(text) < 0) return ""; return "string"; }
    if (c == "t" && text.slice(this.jsonAt, this.jsonAt + 4) == "true") { this.jsonAt = this.jsonAt + 4; return "boolean"; }
    if (c == "f" && text.slice(this.jsonAt, this.jsonAt + 5) == "false") { this.jsonAt = this.jsonAt + 5; return "boolean"; }
    if (c == "n" && text.slice(this.jsonAt, this.jsonAt + 4) == "null") { this.jsonAt = this.jsonAt + 4; return "JsonValue"; }
    if (c == "-" || "0123456789".includes(c, 0)) { const start: number = this.jsonAt; this.jsonAt = this.jsonAt + 1; while (this.jsonAt < text.length && "0123456789.eE+-".includes(text.charAt(this.jsonAt), 0)) this.jsonAt = this.jsonAt + 1; return this.jsonAt > start ? "number" : ""; }
    if (c == "[") {
      this.jsonAt = this.jsonAt + 1; let types: string[] = [];
      while (true) {
        while (this.jsonAt < text.length && jsonSpace(text.charCodeAt(this.jsonAt))) this.jsonAt = this.jsonAt + 1;
        if (text.charAt(this.jsonAt) == "]" && types.length == 0) { this.jsonAt = this.jsonAt + 1; return "JsonValue[]"; }
        const element: string = this.jsonType(text, token); if (element == "") return "";
        if (!types.includes(element)) types.push(element);
        while (this.jsonAt < text.length && jsonSpace(text.charCodeAt(this.jsonAt))) this.jsonAt = this.jsonAt + 1;
        if (text.charAt(this.jsonAt) == ",") { this.jsonAt = this.jsonAt + 1; continue; }
        if (text.charAt(this.jsonAt) == "]") { this.jsonAt = this.jsonAt + 1; break; }
        return "";
      }
      return types.length == 1 ? types[0] + "[]" : "(" + types.join("|") + ")[]";
    }
    if (c == "{") {
      this.jsonAt = this.jsonAt + 1; let names: string[] = []; let types: string[] = []; let optionals: boolean[] = []; let tokens: rc<ParserToken>[] = [];
      while (true) {
        while (this.jsonAt < text.length && jsonSpace(text.charCodeAt(this.jsonAt))) this.jsonAt = this.jsonAt + 1;
        if (text.charAt(this.jsonAt) == "}" && names.length == 0) { this.jsonAt = this.jsonAt + 1; break; }
        const keyStart: number = this.jsonAt; if (text.charAt(this.jsonAt) != "\"" || this.jsonString(text) < 0) return "";
        const key: string = text.slice(keyStart + 1, this.jsonAt - 1);
        while (this.jsonAt < text.length && jsonSpace(text.charCodeAt(this.jsonAt))) this.jsonAt = this.jsonAt + 1;
        if (text.charAt(this.jsonAt) != ":") return ""; this.jsonAt = this.jsonAt + 1;
        const value: string = this.jsonType(text, token); if (value == "") return "";
        if (!names.includes(key)) { names.push(key); types.push(value); optionals.push(false); tokens.push(token); }
        while (this.jsonAt < text.length && jsonSpace(text.charCodeAt(this.jsonAt))) this.jsonAt = this.jsonAt + 1;
        if (text.charAt(this.jsonAt) == ",") { this.jsonAt = this.jsonAt + 1; continue; }
        if (text.charAt(this.jsonAt) == "}") { this.jsonAt = this.jsonAt + 1; break; }
        return "";
      }
      return this.objectTypeFrom(names, types, optionals, tokens, token, token);
    }
    return "";
  }
  // Avanza sobre un string JSON (con escapes); -1 si no se cierra.
  jsonString(text: string): number {
    this.jsonAt = this.jsonAt + 1;
    while (this.jsonAt < text.length) {
      const c: string = text.charAt(this.jsonAt);
      if (c == "\\") { this.jsonAt = this.jsonAt + 2; continue; }
      if (c == "\"") { this.jsonAt = this.jsonAt + 1; return this.jsonAt; }
      this.jsonAt = this.jsonAt + 1;
    }
    return -1;
  }
  // Tipo de un patrón de objeto sin anotación: un campo con valor por defecto
  // es opcional y tiene el tipo de ese valor; uno sin valor por defecto necesita tipo.
  patternType(pattern: number): string {
    if (this.node(pattern).get(AttributeKind.Pattern) != "object") { this.report("Un patrón de array en un parámetro necesita tipo: añade ': Tipo'"); return "<error>"; }
    let names: string[] = []; let types: string[] = []; let optionals: boolean[] = []; let tokens: rc<ParserToken>[] = [];
    for (const edge of this.node(pattern).edges) if (edge.role == EdgeRole.ObjectBindings) {
      const binding: rc<AstNode> = this.node(edge.node); const value: number = bindingChildOf(binding, EdgeRole.DefaultValue);
      if (value < 0) { this.reportAt(binding.start, "El campo '" + binding.get(AttributeKind.Property) + "' del patrón necesita tipo: anota el parámetro (por ejemplo { a }: { a: number })"); continue; }
      names.push(binding.get(AttributeKind.Property)); types.push("$valueof$" + numberToString(value)); optionals.push(true); tokens.push(binding.start);
    }
    return this.objectTypeFrom(names, types, optionals, tokens, this.node(pattern).start, this.node(pattern).end);
  }
  // Cuerpo de una función con parámetros desestructurados: primero sus patrones.
  withPatterns(owner: number, body: number): number {
    let patterns: number[] = [];
    for (let at: number = 0; at < this.patternOwners.length; at = at + 1) if (this.patternOwners[at] == owner) patterns.push(this.patternDeclarations[at]);
    if (patterns.length == 0) return body;
    let block: number = body;
    if (this.node(body).kind != NodeKind.BlockStatement) {
      block = this.add(NodeKind.BlockStatement, this.node(body).start, this.node(body).end); this.attr(block, AttributeKind.Form, "expression");
      const result: number = this.add(NodeKind.ReturnStatement, this.node(body).start, this.node(body).end); this.edge(result, EdgeRole.Value, body);
      for (const edge of this.node(owner).edges) if (edge.role == EdgeRole.Operand) this.edge(result, EdgeRole.Operand, edge.node);
      this.edge(block, EdgeRole.Statements, result);
    }
    let edges: AstEdge[] = [];
    for (const pattern of patterns) for (const item of this.withExtras(pattern)) edges.push(new AstEdge(EdgeRole.Statements, item));
    for (const edge of this.nodes[block].edges) edges.push(edge);
    this.nodes[block].edges = edges;
    return block;
  }
  typeParameters(owner: number, packs: boolean): void {
    if (!this.accept("<")) return;
    this.skipNewlines(); let names: string[] = [];
    if (this.check(">")) this.report("La lista de parámetros de tipo no puede estar vacía");
    while (!this.check(">") && !this.check("eof")) {
      // #235: <const T>: el argumento se deduce con su tipo exacto (como con `as const`).
      const exact: boolean = this.check("const") && this.peek(1).kind == "identifier"; if (exact) this.take();
      const start: rc<ParserToken> = this.peek(0); const variadic: boolean = this.accept("...");
      if (variadic && !packs) this.reportAt(start, "Los packs de tipos no están soportados en esta declaración");
      if (!this.check("identifier")) {
        this.report("Se esperaba un nombre de parámetro de tipo");
        while (!this.check("eof") && !this.check(">") && !this.check(",") && !this.check("(") && !this.check("{") && !this.check(";") && !this.check("=")) this.take();
        if (this.accept(",")) { this.skipNewlines(); continue; } break;
      }
      const name: rc<ParserToken> = this.take(); const param: number = this.add(NodeKind.TypeParameter, start, name); let end: rc<ParserToken> = name;
      this.attr(param, AttributeKind.Name, name.lexeme); if (exact) this.attr(param, AttributeKind.Readonly, "true");
      if (names.includes(name.lexeme)) this.reportAt(name, "Parámetro de tipo duplicado '" + name.lexeme + "'");
      names.push(name.lexeme);
      if (variadic) { this.attr(param, AttributeKind.Variadic, "true"); this.attr(owner, AttributeKind.VariadicTypeParameter, name.lexeme); }
      this.skipNewlines();
      if (this.accept("extends")) { this.skipNewlines(); this.attr(param, AttributeKind.Constraint, this.typeName()); end = this.previous(); }
      this.skipNewlines();
      if (this.accept("=")) { this.skipNewlines(); this.attr(param, AttributeKind.Default, this.typeName()); end = this.previous(); }
      this.genericNames.push(name.lexeme); this.genericConstraints.push(this.get(param, AttributeKind.Constraint));
      this.setEnd(param, end); this.edge(owner, EdgeRole.TypeParameters, param); this.skipNewlines();
      if (this.accept(",")) { this.skipNewlines(); continue; }
      if (this.check(">") || this.check(">=") || this.check(">>=")) break;
      this.report("Se esperaba ',' o '>' después del parámetro de tipo");
      if (!this.check("identifier") && !this.check("...")) break;
    }
    this.closeAngle();
  }
  functionDeclaration(allowAnonymous: boolean): number {
    const keyword: rc<ParserToken> = this.take(); const isAsync: boolean = keyword.kind == "async";
    if (isAsync) this.expect("function");
    // #240: function* es un generador (yield dentro del cuerpo).
    const generator: boolean = this.accept("*");
    const decorators: number[] = this.decorators();
    const anonymous: boolean = allowAnonymous && (this.check("(") || this.check("<"));
    const name: rc<ParserToken> = anonymous ? this.peek(0) : this.expect("identifier");
    const result: number = this.add(NodeKind.FunctionDeclaration, keyword, name);
    this.prependDecorators(result, decorators);
    if (anonymous) this.attr(result, AttributeKind.Anonymous, "true"); else this.attr(result, AttributeKind.Name, name.lexeme);
    this.attr(result, AttributeKind.Async, isAsync ? "true" : "false");
    if (generator) this.attr(result, AttributeKind.Generator, "true");
    this.typeParameters(result, true); this.parametersInto(result, false, false);
    let annotation: string = ""; if (this.accept(":")) annotation = this.typeName();
    const at: rc<ParserToken> = this.peek(0); const signature: boolean = this.check(";");
    // El atributo se escribe al terminar el cuerpo, cuando se sabe si devuelve algo.
    const slot: number = this.nodes[result].attributes.length; this.attr(result, AttributeKind.ReturnType, annotation);
    const outerReturns: number = this.valueReturns; this.valueReturns = 0;
    let body: number = -1; const outerGenerator: boolean = this.generatorBody; this.generatorBody = generator; const outerAsync: boolean = this.asyncBody; this.asyncBody = isAsync && !generator;
    // Sin cuerpo (`function f(x: T): R;`): una firma, de @cpp_native o de sobrecarga (#411).
    if (this.accept(";")) { body = this.add(NodeKind.BlockStatement, this.previous(), this.previous()); this.attr(body, AttributeKind.Form, "signature"); }
    else { const open: rc<ParserToken> = this.expect("{"); this.argumentOwners.push(result); body = this.withPatterns(result, this.block(open)); this.argumentOwners.pop(); }
    this.generatorBody = outerGenerator; this.asyncBody = outerAsync;
    const inferred: string = this.inferredReturn(annotation, at, anonymous ? "La función" : "La función '" + name.lexeme + "'", isAsync, !signature && !generator && decorators.length == 0, !signature);
    this.nodes[result].attributes[slot] = new AstAttribute(AttributeKind.ReturnType, inferred);
    this.valueReturns = outerReturns;
    this.edge(result, EdgeRole.Body, body); this.setEnd(result, this.node(body).end); return result;
  }
  // abstract class X (#535): `abstract` no es palabra reservada.
  abstractClass(): boolean { return this.check("identifier") && this.peek(0).lexeme == "abstract" && this.peek(1).kind == "class"; }
  abstractMember(): boolean { return this.check("identifier") && this.peek(0).lexeme == "abstract" && ["identifier","readonly","async","string","protected","public"].includes(this.peek(1).kind); }
  classDeclaration(keyword: rc<ParserToken>, allowAnonymous: boolean): number {
    const decorators: number[] = this.decorators();
    const anonymous: boolean = allowAnonymous && (this.check("{") || this.check("<"));
    const name: rc<ParserToken> = anonymous ? this.peek(0) : this.expect("identifier"); const result: number = this.add(NodeKind.ClassDeclaration, keyword, name);
    this.prependDecorators(result, decorators);
    if (anonymous) this.attr(result, AttributeKind.Anonymous, "true"); else this.attr(result, AttributeKind.Name, name.lexeme);
    this.typeParameters(result, true); this.heritage(result, true); this.expect("{"); const ownName: string = anonymous ? "anon" + numberToString(result) : name.lexeme; this.privateNames(ownName); this.classNames.push(ownName);
    while (!this.check("}") && !this.check("eof")) {
      this.skipNewlines(); if (this.check("}") || this.check("eof")) break;
      if (!this.accept(";")) {
        const before: number = this.current;
        const memberDecorators: number[] = this.decorators();
        if (this.check("}") || this.check("eof")) { this.report("El decorador necesita un miembro de clase"); break; }
        let access: string = ""; let isAbstract: boolean = false; let isOverride: boolean = false; if (this.abstractMember()) { this.take(); isAbstract = true; }
        if (this.check("public") || this.check("private") || this.check("protected")) access = this.take().lexeme;
        if (this.abstractMember()) { this.take(); isAbstract = true; }
        let isReadonly: boolean = this.accept("readonly"); const isStatic: boolean = this.accept("static");
        // override solo dice que se sabe que se está cambiando algo heredado: hace falta heredar.
        if (this.check("identifier") && this.peek(0).lexeme == "override" && ["identifier","readonly","async"].includes(this.peek(1).kind)) {
          const word: rc<ParserToken> = this.take(); if (this.get(result, AttributeKind.Extends) == "") this.reportAt(word, "'override' necesita una clase con extends"); isOverride = true;
        }
        if (this.abstractMember()) { this.take(); isAbstract = true; }
        if (!isReadonly) isReadonly = this.accept("readonly");
        // `async metodo()`: `async` solo es modificador si le sigue el nombre del método.
        let isAsync: boolean = false;
        if (this.check("async") && (this.peek(1).kind == "identifier" || this.peek(1).kind == "*" || this.peek(1).kind == "[" || (this.keywordWord(this.peek(1)) && this.peek(2).kind == "("))) { this.take(); isAsync = true; }
        // get valor(): T { … } y set valor(v: T) { … }: métodos que se llaman "get valor" y "set valor".
        let accessor: string = ""; if (!isAsync && this.check("identifier") && ["get","set"].includes(this.peek(0).lexeme) && this.peek(1).kind == "identifier") accessor = this.take().lexeme + " ";
        const generator: boolean = this.accept("*"); // *walk() { … }: el método es un generador
        // #200: un operador se declara como método con el nombre entre comillas ("+"(o: T): T).
        const quoted: boolean = this.check("string");
        const member: rc<ParserToken> = quoted ? this.take() : this.symbolAhead() ? this.symbolName() : this.fieldName();
        if (member.lexeme.startsWith("__priv_")) access = "private";
        if (quoted && !operatorMethodNames().includes(member.lexeme)) this.reportAt(member, "'" + member.lexeme + "' no es un operador que se pueda definir; se admiten: " + operatorMethodNames().join(" "));
        if (quoted && !(this.check("(") || this.check("<"))) this.reportAt(member, "Un operador se define como método: \"" + member.lexeme + "\"(...): T { ... }");
        if (quoted && isStatic) this.reportAt(member, "Un operador no puede ser static: se busca en la clase del operando izquierdo");
        const item: number = this.add(NodeKind.ClassField, member, member); this.attr(item, AttributeKind.Name, accessor + member.lexeme);
        if (accessor != "" && !this.check("(")) this.reportAt(member, "'" + accessor.trim() + " " + member.lexeme + "' necesita paréntesis: " + accessor + member.lexeme + "() { … }");
        this.prependDecorators(item, memberDecorators);
        if (access != "") this.attr(item, AttributeKind.Access, access);
        if (isStatic) this.attr(item, AttributeKind.IsStatic, "true");
        if (isReadonly) this.attr(item, AttributeKind.Readonly, "true");
        if (isAbstract) this.attr(item, AttributeKind.Abstract, "true"); if (isOverride) this.attr(item, AttributeKind.Override, "true");
        if (this.check("(") || this.check("<")) {
          this.setKind(item, NodeKind.ClassMethod); if (isAsync) this.attr(item, AttributeKind.Async, "true"); if (generator) this.attr(item, AttributeKind.Generator, "true"); this.typeParameters(item, false); this.parametersInto(item, false, member.lexeme == "constructor" && !isStatic);
          const isConstructor: boolean = member.lexeme == "constructor"; if (generator && (isConstructor || quoted)) this.reportAt(member, "'" + member.lexeme + "' no puede ser un generador");
          let annotation: string = ""; if (this.accept(":")) annotation = this.typeName();
          const at: rc<ParserToken> = this.peek(0);
          if (isAbstract) {
            // abstract area(): number; lo escribe cada clase hija.
            if (annotation == "") { this.reportAt(at, "E1002: El método abstracto '" + member.lexeme + "' necesita un tipo de retorno: añade ': Tipo' después de los parámetros (por ejemplo ': void' o ': number')"); annotation = "<error>"; }
            if (this.check("{")) this.reportAt(at, "E4507: Un método abstract no lleva cuerpo: lo escribe cada clase hija"); this.attr(item, AttributeKind.ReturnType, annotation); if (this.check("{")) { this.block(this.expect("{")); this.setEnd(item, this.previous()); } else this.setEnd(item, this.terminator()); this.edge(result, EdgeRole.Methods, item); continue;
          }
          const slot: number = this.nodes[item].attributes.length; this.attr(item, AttributeKind.ReturnType, annotation);
          const outerReturns: number = this.valueReturns; this.valueReturns = 0;
          const outerGenerator: boolean = this.generatorBody; this.generatorBody = generator; const outerAsync: boolean = this.asyncBody; this.asyncBody = isAsync && !generator;
          const open: rc<ParserToken> = this.expect("{"); this.argumentOwners.push(item); const body: number = this.withPatterns(item, this.block(open)); this.argumentOwners.pop(); this.generatorBody = outerGenerator; this.asyncBody = outerAsync;
          let inferred: string = annotation;
          if (isConstructor) { if (inferred == "") inferred = "void"; }
          else inferred = this.inferredReturn(annotation, at, "El método '" + member.lexeme + "'", isAsync, !generator && memberDecorators.length == 0, true);
          this.nodes[item].attributes[slot] = new AstAttribute(AttributeKind.ReturnType, inferred);
          this.valueReturns = outerReturns;
          this.edge(item, EdgeRole.Body, body); this.setEnd(item, this.node(body).end);
          this.edge(result, EdgeRole.Methods, item);
        } else {
          if (isAsync) this.report("'async' solo puede ir delante de un método"); if (generator) this.report("'*' solo puede ir delante de un método");
          // campo?: T es campo: T | undefined, que empieza en undefined.
          if (this.check("!") && this.peek(1).kind == ":") { this.take(); this.attr(item, AttributeKind.Form, "definite"); } // campo!: T: se le da valor antes de usarlo
          const optional: boolean = this.accept("?"); if (optional) this.attr(item, AttributeKind.Optional, "true"); const slot: number = this.nodes[item].attributes.length; this.attr(item, AttributeKind.Type, "");
          let written: string = ""; if (optional || this.check(":") || !this.check("=")) { this.expect(":"); written = this.typeName(); if (optional || this.get(item, AttributeKind.Form) == "definite") written = (written.includes("=>") ? "(" + written + ")" : written) + " | undefined"; }
          if (this.accept("=")) {
            const value: number = this.expression(); this.edge(item, EdgeRole.DefaultValue, value);
            // name = "MiError", items = new Set<string>(): el tipo se ve en el propio valor.
            if (written == "") { written = this.valueFieldType(value); if (written == "") this.reportAt(member, "El campo '" + member.lexeme + "' necesita tipo: su valor no dice de qué es\nayuda: escribe " + member.lexeme + ": Tipo = …" + this.emptyValueHint(value)); }
          } else if (optional || this.get(item, AttributeKind.Form) == "definite") { const none: number = this.add(NodeKind.IdentifierExpression, member, member); this.attr(none, AttributeKind.Name, "undefined"); this.edge(item, EdgeRole.DefaultValue, none); }
          this.nodes[item].attributes[slot] = new AstAttribute(AttributeKind.Type, written);
          this.setEnd(item, this.terminator()); this.edge(result, EdgeRole.Fields, item);
        }
        if (this.current == before) { this.report("Miembro de clase no reconocido"); this.take(); }
      }
    }
    this.classNames.pop(); this.setEnd(result, this.expect("}")); return result;
  }
  // #x dentro de class A es el campo o método privado __priv_A_x: así una hija puede tener otro #x.
  privateNames(owner: string): void {
    let depth: number = 0;
    for (let at: number = this.current; at < this.tokens.length; at = at + 1) {
      const token: rc<ParserToken> = this.tokens[at];
      if (token.kind == "{" || token.kind == "interpolation-start") depth = depth + 1;
      else if (token.kind == "}" || token.kind == "interpolation-end") { if (depth == 0) return; depth = depth - 1; }
      else if (token.kind == "identifier" && token.lexeme.startsWith("#")) this.tokens[at] = new ParserToken("identifier", "__priv_" + owner + "_" + token.lexeme.slice(1, token.lexeme.length), token.offset, token.line, token.column, token.endOffset, token.endLine, token.endColumn);
    }
  }
  // [Symbol.iterator], como nombre de un miembro o detrás de un objeto: el método __iterator.
  symbolAhead(): boolean { return this.check("[") && this.peek(1).lexeme == "Symbol" && this.peek(2).kind == "." && ["iterator","asyncIterator"].includes(this.peek(3).lexeme) && this.peek(4).kind == "]"; }
  symbolName(): rc<ParserToken> {
    const open: rc<ParserToken> = this.take(); this.take(); this.take(); const word: string = this.take().lexeme; const close: rc<ParserToken> = this.take();
    return new ParserToken("identifier", word == "iterator" ? "__iterator" : "__asyncIterator", open.offset, open.line, open.column, close.endOffset, close.endLine, close.endColumn);
  }
  // { a: T; b?: U } en un tipo: una interfaz sintética con nombre estable por
  // forma (campos y tipos, sin importar el orden). La misma forma se reutiliza.
  // #226: { [K in …] …: … } (con readonly/+readonly/-readonly delante).
  mappedStart(): boolean {
    let at: number = 0; while (this.peek(at).kind == "newline") at = at + 1;
    if (this.peek(at).kind == "-" || this.peek(at).kind == "+") at = at + 1;
    if (this.peek(at).kind == "readonly") at = at + 1;
    return this.peek(at).kind == "[" && this.peek(at + 1).kind == "identifier" && this.peek(at + 2).kind == "in";
  }
  // { [K in Claves]?: V }: una interfaz derivada "Mapped" con la especificación
  // claves~modificadores~valor (K en el valor es $key$). Dentro de un alias genérico
  // que la usa con sus parámetros queda como $mapped<…> y se expande en cada uso.
  mappedType(open: rc<ParserToken>): string {
    this.skipNewlines(); let readonlyMod: string = "";
    if (this.check("-") || this.check("+")) { readonlyMod = this.take().kind; this.expect("readonly"); } else if (this.accept("readonly")) readonlyMod = "+";
    this.expect("["); const key: rc<ParserToken> = this.expect("identifier"); this.expect("in");
    const keys: string = this.typeName();
    if (this.check("as")) { this.report("El remapeo de claves con 'as' en un mapped type todavía no está soportado"); while (!this.check("]") && !this.check("eof")) this.take(); }
    this.expect("]"); let optionalMod: string = "";
    if (this.check("-") || this.check("+")) { optionalMod = this.take().kind; this.expect("?"); } else if (this.accept("?")) optionalMod = "+";
    this.expect(":"); const outerKey: string = this.mappedKey; this.mappedKey = key.lexeme;
    const value: string = this.typeName(); this.mappedKey = outerKey;
    if (!this.accept(";")) this.accept(","); this.skipNewlines(); this.expect("}");
    // Modificadores como dígitos (0 sin cambio, 1 añade, 2 quita): sin letras que el binder lea como nombres.
    const spec: string = keys + "~" + (readonlyMod == "+" ? "1" : readonlyMod == "-" ? "2" : "0") + (optionalMod == "+" ? "1" : optionalMod == "-" ? "2" : "0") + "~" + value;
    let generic: boolean = false;
    for (const param of this.aliasParams) if (containsWord(spec, param)) generic = true;
    if (generic) return "$mapped<" + spec + ">";
    let none: string[] = []; return this.derivedType("Mapped", spec, none, open);
  }
  objectType(): string {
    const open: rc<ParserToken> = this.take();
    if (this.mappedStart()) return this.mappedType(open);
    this.skipNewlines();
    if (this.indexSignatureStart()) {
      const signature: string = this.indexSignature(); if (!this.accept(";")) this.accept(","); this.skipNewlines();
      if (!this.check("}")) this.report("Un tipo objeto con campos fijos y una index signature todavía no está soportado: declara una interface (interface T { campo: X; [k: string]: Y })");
      while (!this.check("}") && !this.check("eof")) this.take();
      this.expect("}"); return signature;
    }
    let names: string[] = []; let types: string[] = []; let optionals: boolean[] = []; let tokens: rc<ParserToken>[] = []; let fixed: number[] = [];
    this.skipNewlines();
    while (!this.check("}") && !this.check("eof")) {
      const before: number = this.current;
      if (this.readonlyField()) fixed.push(names.length); const member: rc<ParserToken> = this.check("string") ? this.take() : this.fieldName();
      const optional: boolean = this.accept("?"); let memberType: string = "";
      if (this.check("(")) memberType = this.methodType(); else { this.expect(":"); memberType = this.typeName(); }
      if (names.includes(member.lexeme)) this.reportAt(member, "Campo duplicado '" + member.lexeme + "' en el tipo objeto");
      names.push(member.lexeme); types.push(memberType); optionals.push(optional); tokens.push(member);
      if (!this.accept(";")) this.accept(",");
      this.skipNewlines();
      if (this.current == before) { this.report("Miembro de tipo objeto no reconocido"); this.take(); }
    }
    const close: rc<ParserToken> = this.expect("}"); this.readonlyFields = fixed;
    return this.objectTypeFrom(names, types, optionals, tokens, open, close);
  }
  // La interfaz sintética de una forma; la misma forma da el mismo nombre.
  objectTypeFrom(names: string[], types: string[], optionals: boolean[], tokens: rc<ParserToken>[], open: rc<ParserToken>, close: rc<ParserToken>, fixed: boolean = false): string {
    let order: number[] = []; for (let at: number = 0; at < names.length; at = at + 1) order.push(at); const only: number[] = this.readonlyFields; this.readonlyFields = [];
    order.sort((a: number, b: number): number => compareText(names[a], names[b]));
    let key: string = ""; let label: string = "";
    for (const at of order) { key = key + (fixed || only.includes(at) ? "readonly " : "") + names[at] + (optionals[at] ? "?:" : ":") + types[at] + ";"; label = label + "_" + names[at]; }
    // { item: T } dentro de algo genérico en T: la interfaz sintética también lo es.
    let used: string[] = []; let constraints: string[] = [];
    for (let at: number = this.genericNames.length - 1; at >= 0; at = at - 1) {
      const generic: string = this.genericNames[at]; if (used.includes(generic)) continue; let found: boolean = false;
      for (const text of types) if (containsWord(text,generic)) found = true;
      for (const text of constraints) if (containsWord(text,generic)) found = true;
      if (found) { used.push(generic); constraints.push(this.genericConstraints[at]); }
    }
    used.reverse(); constraints.reverse(); if (used.length > 0) key = key + "<" + used.join(",") + ">";
    let h1: number = 0; let h2: number = 2166136261;
    for (let at: number = 0; at < key.length; at = at + 1) { const ch: number = key.charCodeAt(at); h1 = (h1 * 31 + ch) % 4294967296; h2 = (((h2 ^ ch) >>> 0) * 16777619) % 4294967296; }
    if (h1 < 0) h1 = h1 + 4294967296; if (h2 < 0) h2 = h2 + 4294967296;
    const name: string = "__Obj" + label + "_" + numberToString(h1) + "_" + numberToString(h2);
    if (!this.objectTypeNames.includes(name)) {
      const declaration: number = this.add(NodeKind.InterfaceDeclaration, open, close); this.attr(declaration, AttributeKind.Name, name);
      for (let at: number = 0; at < used.length; at = at + 1) {
        const parameter: number = this.add(NodeKind.TypeParameter, open, open); this.attr(parameter, AttributeKind.Name, used[at]);
        if (constraints[at] != "") this.attr(parameter, AttributeKind.Constraint, constraints[at]); this.edge(declaration, EdgeRole.TypeParameters, parameter);
      }
      for (let at: number = 0; at < names.length; at = at + 1) {
        const item: number = this.add(NodeKind.InterfaceField, tokens[at], tokens[at]); this.attr(item, AttributeKind.Name, names[at]);
        this.attr(item, AttributeKind.Type, types[at]); this.attr(item, AttributeKind.Optional, optionals[at] ? "true" : "false"); this.edge(declaration, EdgeRole.Fields, item);
        if (fixed || only.includes(at)) this.attr(item, AttributeKind.Readonly, "true");
      }
      this.objectTypes.push(declaration); this.objectTypeNames.push(name);
    }
    return used.length == 0 ? name : name + "<" + used.join(",") + ">";
  }
  // Partial/Required/Pick/Omit<X>: interfaz sintética sin campos que el binder
  // rellena a partir de X (Underlying = "Tipo#X#claves").
  derivedType(kind: string, source: string, keys: string[], token: rc<ParserToken>): string {
    let label: string = ""; for (let at: number = 0; at < source.length; at = at + 1) { const code: number = source.charCodeAt(at); if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code == 95) label = label + source.charAt(at); }
    const key: string = kind + "#" + source + "#" + keys.join(","); let h1: number = 0; let h2: number = 2166136261;
    for (let at: number = 0; at < key.length; at = at + 1) { const ch: number = key.charCodeAt(at); h1 = (h1 * 31 + ch) % 4294967296; h2 = (((h2 ^ ch) >>> 0) * 16777619) % 4294967296; }
    if (h1 < 0) h1 = h1 + 4294967296; if (h2 < 0) h2 = h2 + 4294967296;
    const name: string = "__" + kind + "_" + label + "_" + numberToString(h1) + "_" + numberToString(h2);
    let found: boolean = false;
    for (const id of this.objectTypes) if (this.get(id, AttributeKind.Name) == name && this.get(id, AttributeKind.Underlying) == key) { found = true; break; }
    if (!found) {
      const declaration: number = this.add(NodeKind.InterfaceDeclaration, token, token); this.attr(declaration, AttributeKind.Name, name); this.attr(declaration, AttributeKind.Underlying, key);
      this.objectTypes.push(declaration); this.objectTypeNames.push(name);
    }
    return name;
  }
  // "a" | "b" (tipos literales de string) -> [a, b].
  literalKeys(text: string): string[] {
    let keys: string[] = [];
    for (const part of text.split(" | ")) { if (part.startsWith("$lit:string=")) keys.push(part.slice(12, part.length)); else this.report("Las claves de Pick/Omit/Record tienen que ser literales de string (\"a\" | \"b\")"); }
    return keys;
  }
  // extends A, B y, en una clase, implements C, D. Los tipos quedan como texto, uno por atributo.
  heritage(owner: number, isClass: boolean): void {
    if (this.followedByNewline("extends") || (isClass && this.followedByNewline("implements"))) this.skipNewlines();
    if (this.accept("extends")) {
      const before: rc<ParserToken> = this.peek(0); let count: number = 0;
      while (true) { this.skipNewlines(); this.attr(owner, AttributeKind.Extends, this.typeName()); count = count + 1; if (!this.accept(",")) break; }
      if (isClass && count > 1) this.reportAt(before, "Una clase solo puede extender una");
      if (isClass && this.followedByNewline("implements")) this.skipNewlines();
    }
    if (isClass && this.acceptWord("implements")) while (true) { this.skipNewlines(); this.attr(owner, AttributeKind.Implements, this.typeName()); if (!this.accept(",")) break; }
    if (this.followedByNewline("{")) this.skipNewlines();
  }
  followedByNewline(value: string): boolean { let at: number = 0; while (this.peek(at).kind == "newline") at = at + 1; return at > 0 && (this.peek(at).kind == value || (this.peek(at).kind == "identifier" && this.peek(at).lexeme == value)); }
  literalFieldType(id: number): string {
    const n: rc<AstNode> = this.node(id); if (nodeKindName(n.kind).startsWith("Template")) return "string";
    if (n.kind == NodeKind.UnaryExpression && this.get(id, AttributeKind.Operator) == "-") return "number";
    const kept: string = n.kind == NodeKind.LiteralExpression ? this.get(id, AttributeKind.LiteralType) : ""; return ["string","number","boolean"].includes(kept) ? kept : "";
  }
  // El tipo de un campo sin anotar, por su valor: escrito si se ve (new Map<K, V>(), una flecha con
  // sus tipos); si no, el del valor ($valueof$), que lo saca el checker. "" si el valor está vacío.
  valueFieldType(id: number): string {
    const literal: string = this.literalFieldType(id); if (literal != "") return literal; const n: rc<AstNode> = this.node(id);
    if (n.kind == NodeKind.ErrorNode) return "<error>";
    if (n.kind == NodeKind.IdentifierExpression && (this.get(id, AttributeKind.Name) == "undefined" || this.get(id, AttributeKind.Name) == "null")) return "";
    if (n.kind == NodeKind.ArrayLiteralExpression) { if (n.edges.length == 0) return ""; for (const edge of n.edges) if (this.node(edge.node).kind != NodeKind.SpreadElement && this.valueFieldType(edge.node) == "") return ""; }
    if (n.kind == NodeKind.NewExpression) {
      const name: string = this.get(id, AttributeKind.ClassName); if (name.endsWith(">")) return name;
      if (["Map","WeakMap","WeakSet","Array","Promise"].includes(name) || (name == "Set" && (n.edges.length == 0 || this.valueFieldType(n.edges[0].node) == ""))) return "";
    }
    if (n.kind == NodeKind.ArrowFunctionExpression) {
      let inputs: string[] = []; let typed: boolean = this.get(id, AttributeKind.ReturnType) != "";
      for (const edge of n.edges) if (edge.role == EdgeRole.Params) { const input: string = this.get(edge.node, AttributeKind.Type); if (input == "" || bindingChildOf(this.node(edge.node), EdgeRole.DefaultValue) >= 0) typed = false; inputs.push(input); }
      if (typed) return "(" + inputs.join(",") + ")=>" + this.get(id, AttributeKind.ReturnType);
    }
    return "$valueof$" + numberToString(id);
  }
  emptyValueHint(id: number): string {
    const n: rc<AstNode> = this.node(id);
    if (n.kind == NodeKind.ArrayLiteralExpression) return ", por ejemplo number[]"; if (n.kind != NodeKind.NewExpression) return "";
    const name: string = this.get(id, AttributeKind.ClassName); return " o new " + name + "<" + (name.endsWith("Map") ? "string, number" : "string") + ">()";
  }
  interfaceDeclaration(keyword: rc<ParserToken>): number {
    const decorators: number[] = this.decorators();
    const name: rc<ParserToken> = this.expect("identifier"); const result: number = this.add(NodeKind.InterfaceDeclaration, keyword, name);
    this.prependDecorators(result, decorators);
    this.attr(result, AttributeKind.Name, name.lexeme); this.typeParameters(result, false); this.heritage(result, false); this.expect("{");
    let indexType: string = ""; let members: number = 0;
    while (!this.check("}") && !this.check("eof")) {
      this.skipNewlines(); if (this.check("}") || this.check("eof")) break;
      // #232: [clave: string]: T (index signature).
      if (this.indexSignatureStart()) { const signature: string = this.indexSignature(); if (indexType != "") this.report("Una interfaz solo puede tener una index signature"); indexType = signature; this.terminator(); continue; }
      members = members + 1;
      const before: number = this.current; const memberDecorators: number[] = this.decorators();
      if (this.check("}") || this.check("eof")) { this.report("El decorador necesita un miembro de interface"); break; }
      // get x(): T; set x(v: T); es el campo x: T (readonly si solo hay get).
      if (this.check("identifier") && ["get","set"].includes(this.peek(0).lexeme) && this.peek(2).kind == "(" && (this.peek(1).kind == "identifier" || this.keywordWord(this.peek(1)))) {
        const reads: boolean = this.take().lexeme == "get"; const word: rc<ParserToken> = this.take(); this.expect("("); let valueType: string = "";
        if (!reads) { this.nameToken(); this.expect(":"); valueType = this.typeName(); } this.expect(")"); if (reads) { this.expect(":"); valueType = this.typeName(); } let known: number = -1;
        for (const edge of this.node(result).edges) if (edge.role == EdgeRole.Fields && this.get(edge.node, AttributeKind.Name) == word.lexeme) known = edge.node;
        if (known < 0) { const field: number = this.add(NodeKind.InterfaceField, word, word); this.attr(field, AttributeKind.Name, word.lexeme); if (reads) this.attr(field, AttributeKind.Readonly, "true"); this.attr(field, AttributeKind.Type, valueType); this.attr(field, AttributeKind.Optional, "false"); this.edge(result, EdgeRole.Fields, field); }
        else { let kept: AstAttribute[] = []; for (const item of this.nodes[known].attributes) if (item.name != AttributeKind.Readonly) kept.push(item); this.nodes[known].attributes = kept; }
        this.terminator(); continue;
      }
      const fixed: boolean = this.readonlyField(); const member: rc<ParserToken> = this.symbolAhead() ? this.symbolName() : this.fieldName();
      const item: number = this.add(NodeKind.InterfaceField, member, member); this.attr(item, AttributeKind.Name, member.lexeme); if (fixed) this.attr(item, AttributeKind.Readonly, "true");
      this.prependDecorators(item, memberDecorators);
      if (this.check("?") && this.peek(1).kind == "(") {
        // onProgress?(m: string): void es onProgress?: (m: string) => void.
        this.take(); this.attr(item, AttributeKind.Type, this.methodType()); this.attr(item, AttributeKind.Optional, "true"); this.edge(result, EdgeRole.Fields, item);
      } else if (this.check("(") || this.check("<")) {
        this.setKind(item, NodeKind.InterfaceMethod); this.typeParameters(item, false); this.parametersInto(item, false, false);
        this.attr(item, AttributeKind.ReturnType, this.returnType("El método '" + member.lexeme + "'")); this.edge(result, EdgeRole.Methods, item);
      } else {
        const optional: boolean = this.accept("?"); this.expect(":"); this.attr(item, AttributeKind.Type, this.typeName());
        this.attr(item, AttributeKind.Optional, optional ? "true" : "false"); this.edge(result, EdgeRole.Fields, item);
      }
      this.setEnd(item, this.terminator());
      if (this.current == before) { this.report("Miembro de interface no reconocido"); this.take(); }
    }
    const close: rc<ParserToken> = this.expect("}"); this.setEnd(result, close);
    // #232: una interfaz que solo es una index signature es un Record (diccionario).
    if (indexType != "" && members == 0 && this.get(result, AttributeKind.Extends) == "") { this.setKind(result, NodeKind.TypeAliasDeclaration); this.attr(result, AttributeKind.Type, indexType); }
    // Con campos fijos, el resto de claves va a un campo oculto #resto (un Map).
    else if (indexType != "") {
      const rest: number = this.add(NodeKind.InterfaceField, close, close); this.attr(rest, AttributeKind.Name, "#resto");
      this.attr(rest, AttributeKind.Type, indexType); this.attr(rest, AttributeKind.Optional, "rest"); this.edge(result, EdgeRole.Fields, rest);
    }
    return result;
  }
  // (a: A, b?: B): R de un método, como el tipo de función (A,Optional<B>)=>R.
  methodType(): string {
    this.expect("("); let params: string[] = []; this.skipNewlines();
    while (!this.check(")") && !this.check("eof")) {
      const rest: boolean = this.accept("..."); this.nameToken(); const optional: boolean = this.accept("?"); this.expect(":"); const input: string = this.typeName();
      params.push(rest ? "..." + input : optional ? "Optional<" + input + ">" : input); if (!this.accept(",")) break;
    }
    this.expect(")"); this.expect(":"); return "(" + params.join(",") + ")=>" + this.typeName();
  }
  indexSignatureStart(): boolean {
    let at: number = 0; if (this.peek(0).kind == "readonly") at = 1;
    return this.peek(at).kind == "[" && this.peek(at + 1).kind == "identifier" && this.peek(at + 2).kind == ":";
  }
  // Un diccionario de valores any o unknown no es un Map: puede ser cualquier objeto (docs/any.md).
  dictionary(key: string, value: string): string {
    for (const word of ["any","unknown","object"]) {
      let at: number = value.indexOf(word,0);
      while (at >= 0) {
        const before: number = at > 0 ? value.charCodeAt(at-1) : 32; const after: number = at+word.length < value.length ? value.charCodeAt(at+word.length) : 32;
        if (!parserWordCode(before) && !parserWordCode(after) && value.indexOf("$lit:",0) < 0) return "$dict<" + value + ">"; at = value.indexOf(word,at+1);
      }
    }
    return "Map<" + key + "," + value + ">";
  }
  // [clave: string | number]: T → Map<clave, T> (lo mismo que Record<clave, T>).
  indexSignature(): string {
    if (this.accept("readonly")) this.report("Una index signature readonly todavía no está soportada");
    this.expect("["); this.expect("identifier"); this.expect(":"); const key: string = this.typeName(); this.expect("]");
    if (key != "string" && key != "number") this.report("La clave de una index signature tiene que ser string o number");
    this.expect(":"); return this.dictionary(key,this.typeName());
  }
  // `do` no es una palabra reservada del lexer: do { … } o do sentencia; while (…).
  doAhead(): boolean { const next: string = this.peek(1).kind; return next == "{" || (next == "identifier" && this.peek(1).line == this.peek(0).line) || ["if","for","while","return","break","continue"].includes(next); }
  // do C while (c) es for (let primera = true; primera || c; primera = false) C: un continue también comprueba c.
  doStatement(keyword: rc<ParserToken>): number {
    const result: number = this.add(NodeKind.ForStatement, keyword, keyword); const name: string = "__do" + numberToString(result);
    const body: number = this.statement(false); this.skipNewlines();
    const until: rc<ParserToken> = this.peek(0); if (!this.accept("while")) { this.report("Falta while después de do { … }"); return result; }
    this.expect("("); const condition: number = this.expression(); const close: rc<ParserToken> = this.peek(0); this.expect(")"); if (this.check(";")) this.take();
    const first: number = this.add(NodeKind.VariableDeclaration, keyword, keyword); this.attr(first, AttributeKind.Name, name); this.attr(first, AttributeKind.Mutable, "true"); this.edge(first, EdgeRole.Initializer, this.truthLiteral("true", keyword));
    this.edge(result, EdgeRole.Initializer, first);
    const either: number = this.add(NodeKind.BinaryExpression, until, close); this.attr(either, AttributeKind.Operator, "||"); this.edge(either, EdgeRole.Left, this.hiddenName(name, until)); this.edge(either, EdgeRole.Right, condition); this.edge(result, EdgeRole.Condition, either);
    const next: number = this.add(NodeKind.AssignmentExpression, until, until); this.edge(next, EdgeRole.Target, this.hiddenName(name, until)); this.edge(next, EdgeRole.Value, this.truthLiteral("false", until)); this.edge(result, EdgeRole.Increment, next);
    this.edge(result, EdgeRole.Body, body); this.setEnd(result, close); return result;
  }
  hiddenName(name: string, at: rc<ParserToken>): number { const made: number = this.add(NodeKind.IdentifierExpression, at, at); this.attr(made, AttributeKind.Name, name); return made; }
  truthLiteral(value: string, at: rc<ParserToken>): number { const made: number = this.add(NodeKind.LiteralExpression, at, at); this.attr(made, AttributeKind.LiteralType, "boolean"); this.attr(made, AttributeKind.Value, value); this.attr(made, AttributeKind.Raw, value); return made; }
  // ¿Lo que hay dentro de for ( … ) es un for…of o for…in (sin ';' a nivel 0)?
  forIterationAhead(): boolean {
    let cursor: number = 0; let depth: number = 0; let hasOfIn: boolean = false;
    while (this.peek(cursor).kind != "eof") {
      const kind: string = this.peek(cursor).kind;
      if (kind == "(" || kind == "[" || kind == "{") depth = depth + 1;
      else if (kind == ")" || kind == "]" || kind == "}") {
        if (depth == 0) break;
        depth = depth - 1;
      } else if (depth == 0) {
        if (kind == ";") return false;
        if (cursor > 0 && (kind == "of" || kind == "in")) hasOfIn = true;
      }
      cursor = cursor + 1;
    }
    return hasOfIn;
  }
  forStatement(keyword: rc<ParserToken>): number {
    const awaited: boolean = this.accept("await"); this.expect("(");
    const result: number = this.add(NodeKind.ForStatement, keyword, keyword);
    let iteration: boolean = false; let pattern: number = -1; let patternName: string = ""; let early: number[] = [];
    let loopTargets: number[] = []; let loopNames: string[] = [];
    if (this.check("let") || this.check("const")) {
      const saved: number = this.current;
      iteration = this.forIterationAhead();
      if (iteration) {
        const bindingKeyword: rc<ParserToken> = this.take();
        let binding: number = -1;
        if (this.check("[") || this.check("{")) {
          // for (const [k, v] of x) se reescribe como
          // for (const __forN of x) { const [k, v] = __forN; ... } (destructuring normal).
          pattern = this.add(NodeKind.VariableDeclaration, bindingKeyword, this.peek(0));
          this.attr(pattern, AttributeKind.Mutable, bindingKeyword.kind == "let" ? "true" : "false");
          this.bindingPattern(pattern, this.check("["));
          if (this.accept(":")) this.attr(pattern, AttributeKind.DeclaredType, this.typeName());
          this.setEnd(pattern, this.previous());
          patternName = "__for" + numberToString(result);
          binding = this.add(NodeKind.VariableDeclaration, bindingKeyword, bindingKeyword);
          this.attr(binding, AttributeKind.Name, patternName); this.attr(binding, AttributeKind.Mutable, "false");
        } else {
          const name: rc<ParserToken> = this.nameToken();
          binding = this.add(NodeKind.VariableDeclaration, bindingKeyword, name);
          this.attr(binding, AttributeKind.Name, name.lexeme); this.attr(binding, AttributeKind.Mutable, bindingKeyword.kind == "let" ? "true" : "false");
          if (this.accept(":")) this.attr(binding, AttributeKind.DeclaredType, this.typeName());
        }
        const iterationToken: rc<ParserToken> = this.take();
        this.setKind(result, iterationToken.kind == "of" ? NodeKind.ForOfStatement : NodeKind.ForInStatement);
        if (iterationToken.kind == "of") this.attr(result, AttributeKind.Await, awaited ? "true" : "false");
        else if (awaited) this.report("for await requiere of");
        this.edge(result, EdgeRole.Binding, binding);
        const iterable: number = this.expression(); this.edge(result, iterationToken.kind == "of" ? EdgeRole.Iterable : EdgeRole.Target, iterable);
      } else {
        this.current = saved; const first: number = this.variable(true); const declared: number[] = this.withExtras(first);
        // for (let i = 0, n = xs.length; …): las demás van delante del bucle; todas, si alguna usa la primera.
        if (declared.length > 1) {
          let uses: boolean = false; for (let at: number = saved + 2; at < this.current; at = at + 1) if (this.tokens[at].kind == "identifier" && this.tokens[at].lexeme == this.get(first, AttributeKind.Name)) uses = true;
          for (const item of declared) if (item != first || uses) early.push(item); if (!uses) this.edge(result, EdgeRole.Initializer, first);
        } else this.edge(result, EdgeRole.Initializer, first);
      }
    } else if (!this.accept(";")) {
      if (this.forIterationAhead()) {
        // for (x of xs), for ([k, v] of map), for ({ a, b } of items), for (k in obj):
        // se reescribe como for (const __forN of/in xs) { <asignación(es)>; cuerpo }.
        iteration = true;
        const targetStart: rc<ParserToken> = this.peek(0);
        patternName = "__for" + numberToString(result);
        const binding: number = this.add(NodeKind.VariableDeclaration, targetStart, targetStart);
        this.attr(binding, AttributeKind.Name, patternName); this.attr(binding, AttributeKind.Mutable, "false");
        if (this.check("[") || this.check("{")) {
          const mark: number = this.assignTargets.length;
          pattern = this.add(NodeKind.VariableDeclaration, targetStart, targetStart);
          this.attr(pattern, AttributeKind.Mutable, "false");
          this.assignPattern(pattern, this.check("["));
          this.setEnd(pattern, this.previous());
          for (let k: number = mark; k < this.assignTargets.length; k = k + 1) {
            loopTargets.push(this.assignTargets[k]); loopNames.push(this.assignNames[k]);
          }
          while (this.assignTargets.length > mark) { this.assignTargets.pop(); this.assignNames.pop(); }
        } else {
          const target: number = this.postfix();
          if (this.validAssignTarget(target)) { loopTargets.push(target); loopNames.push(patternName); }
        }
        let isOf: boolean = true;
        if (this.check("of") || this.check("in")) {
          const iterationToken: rc<ParserToken> = this.take();
          isOf = iterationToken.kind == "of";
        } else {
          this.report("Se esperaba 'of' o 'in' en el bucle for");
        }
        this.setKind(result, isOf ? NodeKind.ForOfStatement : NodeKind.ForInStatement);
        if (isOf) this.attr(result, AttributeKind.Await, awaited ? "true" : "false");
        else if (awaited) this.report("for await requiere of");
        this.edge(result, EdgeRole.Binding, binding);
        const iterable: number = this.expression(); this.edge(result, isOf ? EdgeRole.Iterable : EdgeRole.Target, iterable);
      } else {
        const value: number = this.expression(); const init: number = this.add(NodeKind.ExpressionStatement, this.node(value).start, this.terminator());
        this.edge(init, EdgeRole.Expression, value); this.edge(result, EdgeRole.Initializer, init);
      }
    }
    if (!iteration) {
      if (awaited) this.report("for await requiere of");
      if (!this.check(";")) this.edge(result, EdgeRole.Condition, this.expression());
      this.expect(";"); if (!this.check(")")) {
        const step: number = this.expression();
        // i++, j--: los dos, en orden, como los elementos de una lista que nadie usa.
        if (this.check(",")) { const steps: number = this.add(NodeKind.ArrayLiteralExpression, this.node(step).start, this.node(step).end); this.edge(steps, EdgeRole.Elements, step); while (this.accept(",")) this.edge(steps, EdgeRole.Elements, this.expression()); this.setEnd(steps, this.previous()); this.edge(result, EdgeRole.Increment, steps); }
        else this.edge(result, EdgeRole.Increment, step);
      }
    }
    this.expect(")"); const bodyAt: number = this.current; let body: number = this.statement(false);
    if (early.length > 0) for (let at: number = bodyAt; at < this.current; at = at + 1) if (["=>","function"].includes(this.tokens[at].kind)) { this.reportAt(this.tokens[at], "Una función dentro de un for que declara varias variables no está soportada: declara las demás antes del bucle"); break; }
    if (pattern >= 0 || loopTargets.length > 0) {
      // Bloque con el destructuring del patrón / asignaciones del destino y después el cuerpo original.
      const blockStart: rc<ParserToken> = pattern >= 0 ? this.node(pattern).start : this.node(loopTargets[0]).start;
      const block: number = this.add(NodeKind.BlockStatement, blockStart, this.node(body).end);
      if (pattern >= 0) {
        const source: number = this.add(NodeKind.IdentifierExpression, blockStart, blockStart);
        this.attr(source, AttributeKind.Name, patternName); this.edge(pattern, EdgeRole.Initializer, source);
        this.finishPattern(pattern); this.pushStatement(block, EdgeRole.Statements, pattern);
      }
      for (let k: number = 0; k < loopTargets.length; k = k + 1) {
        const targetNode: number = loopTargets[k];
        const store: number = this.add(NodeKind.AssignmentExpression, this.node(targetNode).start, this.node(targetNode).end);
        this.edge(store, EdgeRole.Target, targetNode);
        this.edge(store, EdgeRole.Value, this.hiddenName(loopNames[k], this.node(targetNode).start));
        const line: number = this.add(NodeKind.ExpressionStatement, this.node(targetNode).start, this.node(targetNode).end);
        this.edge(line, EdgeRole.Expression, store);
        this.edge(block, EdgeRole.Statements, line);
      }
      this.edge(block, EdgeRole.Statements, body);
      body = block;
    }
    this.edge(result, EdgeRole.Body, body);
    this.setEnd(result, this.node(body).end); if (early.length == 0) return result;
    const around: number = this.add(NodeKind.BlockStatement, keyword, this.node(body).end); for (const item of early) this.edge(around, EdgeRole.Statements, item); this.edge(around, EdgeRole.Statements, result); return around;
  }
  // Una palabra clave (for, delete, default, new…) usada como nombre tras un punto.
  keywordWord(token: rc<ParserToken>): boolean {
    if (token.kind == "string" || token.kind == "number" || token.kind == "identifier" || token.lexeme.length == 0) return false;
    for (let at: number = 0; at < token.lexeme.length; at = at + 1) { const code: number = token.lexeme.charCodeAt(at); if (!((code >= 97 && code <= 122) || (code >= 65 && code <= 90))) return false; }
    return true;
  }
  // Palabras que TypeScript no reserva: valen como nombre de una variable, un parámetro o una función.
  softName(ahead: number): boolean {
    const token: rc<ParserToken> = this.peek(ahead); if (token.kind == "identifier") return true;
    return (token.kind == "type" && token.lexeme != "void") || ["of","as","satisfies","using","union","readonly","async","public","private","protected","static"].includes(token.kind);
  }
  nameToken(): rc<ParserToken> { return this.softName(0) ? this.take() : this.expect("identifier"); }
  // Nombre de un campo: como en TypeScript, vale cualquier palabra clave si le sigue ':', '?' o
  // los parámetros ({ type: "add" }, estatic_ts#532).
  fieldName(): rc<ParserToken> {
    if (this.check("string") && [":","?"].includes(this.peek(1).kind)) return this.take(); // "con-guion"?: T
    if (this.keywordWord(this.peek(0)) && ([":","?","(","<"].includes(this.peek(1).kind) || (this.softName(0) && [",","}"].includes(this.peek(1).kind)))) return this.take();
    return this.expect("identifier");
  }
  // readonly a: T; pero { readonly: T } es un campo que se llama así.
  readonlyField(): boolean {
    if (!this.check("readonly") || [":","?","(","<",",","}"].includes(this.peek(1).kind)) return false;
    this.take(); return true;
  }
  // Un '|' de una unión, también al principio de la línea siguiente.
  unionBar(): boolean {
    let at: number = 0; while (this.peek(at).kind == "newline") at = at + 1;
    if (this.peek(at).kind != "|") return false;
    this.skipNewlines(); this.take(); this.skipNewlines(); return true;
  }
  typeName(): string {
    if (!this.enter()) return "<error>";
    this.skipNewlines(); const outerConst: boolean = this.constMemory; this.constMemory = false; const outerOperand: boolean = this.typeOperand; this.typeOperand = false;
    this.unionBar(); let result: string = this.typeInner(); this.constMemory = outerConst; this.typeOperand = outerOperand;
    // #231: `x is T` como tipo de retorno (type predicate) → $pred<$param$x$,T>.
    if (this.check("identifier") && this.peek(0).lexeme == "is" && simpleTypeName(result)) { this.take(); result = "$pred<$param$" + result + "$," + this.typeName() + ">"; this.leave(); return result; }
    // #227: C extends P ? X : Y. Con C un parámetro del alias, se distribuye sobre uniones.
    if (this.check("extends") && !outerOperand) {
      this.take(); const check: string = result;
      const outerCollecting: boolean = this.inferCollecting; const outerNames: string[] = this.inferNames; this.inferCollecting = true; this.inferNames = [];
      const pattern: string = this.typeInner(); const bound: string[] = this.inferNames;
      this.inferCollecting = outerCollecting; this.inferNames = outerNames;
      this.expect("?");
      const outerVisible: string[] = this.inferVisible; this.inferVisible = outerVisible.concat(bound);
      const yes: string = this.typeName(); this.inferVisible = outerVisible;
      this.expect(":"); const no: string = this.typeName();
      result = (this.aliasParams.includes(check.trim()) ? "$dcond<" : "$cond<") + check + "," + pattern + "," + yes + "," + no + ">";
    }
    this.leave(); return result;
  }
  // Un literal usado como tipo se codifica con el prefijo `$lit:` seguido
  // del tipo y el valor separados por `=`. El prefijo no puede colisionar con
  // un identificador: el lexer solo admite letras, `_` y digitos. El valor se
  // escapa para que un `|` o un `=` no rompan el texto canonico.
  literalType(): string {
    const token: rc<ParserToken> = this.peek(0);
    if (token.kind == "string") { this.take(); return "$lit:string=" + escapeLiteralValue(token.lexeme); }
    if (token.kind == "-" && this.peek(1).kind == "number") { this.take(); return "$lit:number=" + escapeLiteralValue("-" + this.numericText(this.take())); }
    if (token.kind == "number") { this.take(); return "$lit:number=" + escapeLiteralValue(this.numericText(token)); }
    if (token.kind == "true" || token.kind == "false") { this.take(); return "$lit:boolean=" + token.lexeme; }
    return "";
  }
  typeInner(): string {
    if (this.accept("readonly")) return "readonly<" + this.typeName() + ">";
    // Sintaxis estilo C++ de los modificadores de memoria:
    //   const T& -> constRef<T>   const T* -> constPtr<T>
    if (this.check("const")) {
      const keyword: rc<ParserToken> = this.take(); this.constMemory = true;
      const constant: string = this.typeInner();
      if (this.constMemory) { this.constMemory = false; this.reportAt(keyword, "'const' en un tipo requiere '&' (constRef), '*' (constPtr) o '^' (constRc)"); }
      return constant;
    }
    if (this.check("{")) return this.typeSuffix(this.objectType());
    // #230: `texto${T}texto` como tipo → $tpl<partes> (lo combina el checker).
    if (this.accept("template-start")) {
      let parts: string[] = [];
      while (!this.check("template-end") && !this.check("eof")) {
        if (this.check("template-text")) { const text: string = this.take().lexeme; if (text != "") parts.push("$lit:string=" + escapeLiteralValue(text)); }
        else if (this.accept("interpolation-start")) { parts.push(this.typeName()); this.expect("interpolation-end"); }
        else { this.report("Se esperaba texto o ${tipo} en un template literal type"); break; }
      }
      this.expect("template-end");
      if (parts.length == 0) parts.push("$lit:string=");
      return this.typeSuffix("$tpl<" + parts.join(",") + ">");
    }
    // #231: `asserts x is T` como tipo de retorno → $assert<$param$x$,T>.
    if (this.check("identifier") && this.peek(0).lexeme == "asserts" && this.peek(1).kind == "identifier" && this.peek(2).kind == "identifier" && this.peek(2).lexeme == "is") {
      this.take(); const name: string = this.take().lexeme; this.take(); return "$assert<$param$" + name + "$," + this.typeName() + ">";
    }
    // #224: keyof T → keyof<T> (lo resuelve el checker).
    if (this.check("identifier") && this.peek(0).lexeme == "keyof" && ["identifier","type","typeof","{","(","["].includes(this.peek(1).kind)) {
      this.take(); const outer: boolean = this.typeOperand; this.typeOperand = true;
      const operand: string = this.typeInner(); this.typeOperand = outer;
      return this.typeSuffix("keyof<" + operand + ">");
    }
    // #228: infer U dentro de la condición de un tipo condicional.
    if (this.check("identifier") && this.peek(0).lexeme == "infer" && this.peek(1).kind == "identifier") {
      const keyword: rc<ParserToken> = this.take(); const name: rc<ParserToken> = this.take();
      if (!this.inferCollecting) this.reportAt(keyword, "'infer' solo puede ir en la condición de un tipo condicional (T extends … infer U … ? X : Y)");
      else if (!this.inferNames.includes(name.lexeme)) this.inferNames.push(name.lexeme);
      return this.typeSuffix("$infer$" + name.lexeme + "$");
    }
    if (this.check("identifier") && this.inferVisible.includes(this.peek(0).lexeme) && this.peek(1).kind != "." && this.peek(1).kind != "<") return this.typeSuffix("$infer$" + this.take().lexeme + "$");
    if (this.check("identifier") && this.mappedKey != "" && this.peek(0).lexeme == this.mappedKey && this.peek(1).kind != "." && this.peek(1).kind != "<") { this.take(); return this.typeSuffix("$key$"); }
    if (this.accept("typeof")) {
      let query: string = "$typeof$" + this.expect("identifier").lexeme;
      while (this.accept(".")) query = query + "." + (this.check("default") ? this.take().lexeme : this.expect("identifier").lexeme);
      return this.typeSuffix(query);
    }
    if (this.accept("(")) {
      if (!this.check(")") && !this.check("...") && !(this.softName(0) && (this.peek(1).kind == ":" || (this.peek(1).kind == "?" && this.peek(2).kind == ":")))) {
        const grouped: string = this.typeName(); this.expect(")"); return this.typeSuffix("(" + grouped + ")");
      }
      let params: string[] = [];
      while (!this.check(")") && !this.check("eof")) {
        const rest: boolean = this.accept("..."); this.nameToken(); const optional: boolean = this.accept("?"); this.expect(":"); const input: string = this.typeName();
        params.push(rest ? "..." + input : optional ? "Optional<" + input + ">" : input); if (!this.accept(",")) break;
      }
      this.expect(")"); this.expect("=>"); return "(" + params.join(",") + ")=>" + this.typeName();
    }
    if (this.accept("[")) {
      // #233: elementos con nombre ([x: number]), opcionales ([number?]) y
      // expandidos ([...A, ...B]; los resuelve el checker).
      let parts: string[] = [];
      while (!this.check("]") && !this.check("eof")) {
        this.skipNewlines();
        if (this.check("identifier") && (this.peek(1).kind == ":" || (this.peek(1).kind == "?" && this.peek(2).kind == ":"))) { this.take(); const named: boolean = this.accept("?"); this.expect(":"); const element: string = this.typeName(); parts.push(named ? "Optional<" + element + ">" : element); }
        else if (this.accept("...")) parts.push("..." + this.typeName());
        else { const element: string = this.typeName(); parts.push(this.accept("?") ? "Optional<" + element + ">" : element); }
        this.skipNewlines(); if (!this.accept(",")) break;
      }
      this.skipNewlines(); this.expect("]"); return this.typeSuffix("[" + parts.join(",") + "]");
    }
    let result: string = "";
    const literal: string = this.literalType();
    if (literal != "") return this.typeSuffix(literal);
    if (this.check("identifier") || this.check("type")) result = this.take().lexeme;
    else { this.report("E1005: Se esperaba un tipo y se encontró " + this.found() + this.foundArg()); if (!this.check("eof")) this.take(); return "<error>"; }
    while (this.accept(".")) { if (this.check("default")) result = result + "." + this.take().lexeme; else result = result + "." + this.expect("identifier").lexeme; }
    if (result == "TemplateStringsArray") result = "readonly<string[]>";
    if (this.accept("<")) {
      let args: string[] = [];
      while (!this.check(">") && !this.check("eof")) { args.push(this.typeName()); this.skipNewlines(); if (!this.accept(",")) break; this.skipNewlines(); }
      this.closeAngle();
      if (result == "Array" && args.length == 1) result = args[0] + "[]";
      else if (result == "Partial" && args.length == 1 && args[0].startsWith("Map<")) result = args[0];
      else if ((result == "Partial" || result == "Required" || result == "Readonly") && args.length == 1) { let none: string[] = []; result = this.derivedType(result, args[0], none, this.previous()); }
      // Record<"a" | "b", V> es un struct con esos campos; Record<K, V> con K abierto, un Map ordenado.
      else if (result == "Record" && args.length == 2 && args[0].startsWith("$lit:string=")) result = this.derivedType("Record", args[1], this.literalKeys(args[0]), this.previous());
      else if (result == "Record" && args.length == 2) result = this.dictionary(args[0],args[1]);
      // #238: ReadonlyArray/ReadonlyMap/ReadonlySet son el readonly<…> de la colección.
      else if (result == "ReadonlyArray" && args.length == 1) result = "readonly<" + args[0] + "[]>";
      else if (result == "ReadonlyMap" && args.length == 2) result = "readonly<Map<" + args[0] + "," + args[1] + ">>";
      else if (result == "ReadonlySet" && args.length == 1) result = "readonly<Set<" + args[0] + ">>";
      // #239: WeakRef<T> es el weak<T> del dialecto.
      else if (result == "WeakRef" && args.length == 1) result = "weak<" + args[0] + ">";
      else if ((result == "Pick" || result == "Omit") && args.length == 2) result = this.derivedType(result, args[0], this.literalKeys(args[1]), this.previous());
      else result = result + "<" + args.join(",") + ">";
    }
    return this.typeSuffix(result);
  }
  ifChain(firstKeyword: rc<ParserToken>): number {
    let chain: number[] = [];
    let keyword: rc<ParserToken> = firstKeyword;
    while (true) {
      const isComptime: boolean = this.check("identifier") && this.peek(0).lexeme == "comptime";
      if (isComptime) this.take();
      this.expect("("); const condition: number = this.expression(); this.expect(")");
      const thenBranch: number = this.statement(false); this.skipNewlines();
      const nodeId: number = this.add(NodeKind.IfStatement, keyword, this.node(thenBranch).end);
      if (isComptime) this.attr(nodeId, AttributeKind.Form, "comptime");
      this.edge(nodeId, EdgeRole.Condition, condition); this.edge(nodeId, EdgeRole.ThenBranch, thenBranch);
      if (chain.length > 0) this.edge(chain[chain.length - 1], EdgeRole.ElseBranch, nodeId);
      chain.push(nodeId);
      if (!this.accept("else")) break;
      this.skipNewlines();
      if (this.accept("if")) { keyword = this.previous(); continue; }
      const branch: number = this.statement(false);
      this.edge(nodeId, EdgeRole.ElseBranch, branch);
      this.setEnd(nodeId, this.node(branch).end);
      break;
    }
    for (let i: number = chain.length - 2; i >= 0; i = i - 1) this.setEnd(chain[i], this.node(chain[i + 1]).end);
    return chain[0];
  }
  splitMemoryAssign(): string {
    const token: rc<ParserToken> = this.peek(0);
    if ((token.kind == "*=" || token.kind == "^=" || token.kind == "&=") && token.endOffset > token.offset) {
      const modifier: string = token.kind.slice(0, 1);
      this.tokens[this.current] = new ParserToken("=", "=", token.offset + 1, token.line, token.column + 1, token.endOffset, token.endLine, token.endColumn);
      const next: rc<ParserToken> = this.peek(1);
      if (next.kind == ">" && next.offset == token.endOffset) {
        this.tokens[this.current] = new ParserToken("=>", "=>", token.offset + 1, token.line, token.column + 1, next.endOffset, next.endLine, next.endColumn);
        for (let at: number = this.current + 1; at + 1 < this.tokens.length; at = at + 1) this.tokens[at] = this.tokens[at + 1];
        this.tokens.pop();
      }
      return modifier;
    }
    return "";
  }
  typeSuffix(input: string): string {
    let result: string = input;
    while (this.accept("[")) {
      let size: string = "";
      // T[3] / T[N]: array fijo; T["campo"], T[number], T[keyof U], T["a" | "b"]: acceso por índice (#225).
      if (!this.check("]")) {
        if (this.check("identifier") && this.peek(1).kind == "]" && this.mappedKey != "" && this.peek(0).lexeme == this.mappedKey) { this.take(); size = "$key$"; }
        else if (this.check("identifier") && this.peek(1).kind == "]" && this.inferVisible.includes(this.peek(0).lexeme)) size = "$infer$" + this.take().lexeme + "$";
        else if ((this.check("number") || this.check("identifier")) && this.peek(1).kind == "]" && this.peek(0).lexeme != "keyof") size = this.take().lexeme;
        else if (this.check("string") || this.check("type") || this.check("identifier") || this.check("(")) size = this.typeName();
        else this.report("Tamaño de array no válido");
      }
      this.expect("]"); result = result + "[" + size + "]";
    }
    //   T& -> ref<T>   T* -> ptr<T>   (con const delante: constRef / constPtr)
    // Un `&` seguido de otro tipo sigue siendo una interseccion (`A & B`), y un
    // `*` seguido de un operando sigue siendo una multiplicacion (`x as n * 2`).
    //   T^ -> rc<T>   const T^ -> constRc<T>   (#243)
    // `A & {` con espacios es una intersección; `T& {`, el tipo de retorno de una función.
    while (true) {
      let modifier: string = "";
      if (this.check("*=") || this.check("^=") || this.check("&=")) {
        modifier = this.splitMemoryAssign();
      } else if (!(this.check("&") && this.peek(1).kind == "{" && this.peek(0).offset != this.previous().endOffset) && (this.check("&") || this.check("*") || this.check("^") || this.check("~")) && (this.memoryModifierEnd(this.peek(1).kind) || ((this.check("^") || this.check("~")) && this.peek(1).kind == "[") || (this.check("*") && this.peek(1).kind == "[" && this.peek(2).kind == "]"))) {
        modifier = this.take().kind;
      } else break;
      const pointer: boolean = modifier == "*";
      // Un rc sí puede ir en un array: T^[] es rc<T>[].
      //   T~ -> weak<T>   (#244)
      if (modifier == "~") { if (this.constMemory) { this.constMemory = false; this.report("weak<T> no tiene variante const"); } result = "weak<" + result + ">"; if (this.check("[")) return this.typeSuffix(result); continue; }
      if (modifier == "^") {
        result = (this.constMemory ? "constRc<" : "rc<") + result + ">"; this.constMemory = false;
        // #246: T^? es Optional<rc<T>>.
        if (this.check("?") && this.memoryModifierEnd(this.peek(1).kind)) { this.take(); result = "Optional<" + result + ">"; }
        if (this.check("[")) return this.typeSuffix(result); continue;
      }
      if (this.constMemory) { this.constMemory = false; result = (pointer ? "constPtr<" : "constRef<") + result + ">"; }
      else result = (pointer ? "ptr<" : "ref<") + result + ">";
      // #246: T*? / const T*? es Optional<ptr<T>> (un puntero que puede estar vacío).
      if (pointer && this.check("?") && this.memoryModifierEnd(this.peek(1).kind)) { this.take(); result = "Optional<" + result + ">"; }
      if (pointer && this.check("[")) return this.typeSuffix(result);
    }
    if (this.typeOperand) return result;
    const savedOperand: boolean = this.typeOperand;
    while (this.unionBar() || this.check("&")) {
      const isUnion: boolean = !this.check("&");
      if (!isUnion) this.take();
      this.skipNewlines();
      const savedConst: boolean = this.constMemory;
      this.constMemory = false;
      this.typeOperand = true;
      let rhs: string = this.typeInner();
      this.constMemory = savedConst;
      if (isUnion) {
        while (this.accept("&")) {
          this.skipNewlines();
          const savedInnerConst: boolean = this.constMemory;
          this.constMemory = false;
          rhs = rhs + " & " + this.typeInner();
          this.constMemory = savedInnerConst;
        }
        result = result + " | " + rhs;
      } else {
        result = result + " & " + rhs;
      }
    }
    this.typeOperand = savedOperand;
    return result;
  }
  // Tokens que pueden seguir a un `&`/`*` usado como modificador de memoria.
  memoryModifierEnd(kind: string): boolean {
    return kind == ")" || kind == "," || kind == ">" || kind == "=" || kind == ";" || kind == "]" || kind == "|"
      || kind == "&" || kind == "*" || kind == "^" || kind == "~" || kind == "{" || kind == "}" || kind == "newline" || kind == "eof" || kind == "=>"
      || kind == "?" || kind == ":";
  }
  expression(): number {
    const token: rc<ParserToken> = this.peek(0);
    if (!this.enter()) return this.add(NodeKind.ErrorNode, token, token);
    let result: number = -1;
    if (this.arrowStart()) result = this.arrow();
    else result = this.assignment();
    this.continues(["?"]);
    if (this.accept("?")) {
      this.skipNewlines(); const yes: number = this.expression(); this.skipNewlines(); this.expect(":"); this.skipNewlines(); const no: number = this.expression();
      const conditional: number = this.add(NodeKind.TernaryExpression, this.node(result).start, this.node(no).end);
      this.edge(conditional, EdgeRole.Condition, result); this.edge(conditional, EdgeRole.ThenBranch, yes); this.edge(conditional, EdgeRole.ElseBranch, no); result = conditional;
    }
    this.leave(); return result;
  }
  arrowStart(): boolean {
    let cursor: number = this.check("async") && this.peek(1).kind != "=>" ? 1 : 0;
    if (this.softName(cursor) && this.peek(cursor + 1).kind == "=>") return true;
    if (this.peek(cursor).kind != "(") return false;
    const inside: number = cursor + 1; let depth: number = 0;
    while (this.peek(cursor).kind != "eof") {
      const kind: string = this.peek(cursor).kind;
      if (kind == "(") depth = depth + 1;
      else if (kind == ")") { depth = depth - 1; if (depth == 0) break; }
      cursor = cursor + 1;
    }
    cursor = cursor + 1;
    if (this.peek(cursor).kind == "=>") return true;
    if (this.peek(cursor).kind != ":") return false;
    // c ? (a?.b) : xs.map((x) => x): lo de dentro no son parámetros, y una llamada no es un tipo.
    if (this.softName(inside) && ![",", ":", "?", "=", ")"].includes(this.peek(inside + 1).kind)) return false;
    while (this.peek(cursor).kind != "eof" && this.peek(cursor).kind != ";" && this.peek(cursor).kind != "newline") {
      // (x): { a: T } => … y (x): x is { a: T } => …: el tipo objeto se salta entero.
      if (this.peek(cursor).kind == "{") {
        const before: rc<ParserToken> = this.peek(cursor - 1); if (![":","|","&","<",",","("].includes(before.kind) && before.lexeme != "is") return false; let open: number = 0;
        while (this.peek(cursor).kind != "eof") { if (this.peek(cursor).kind == "{") open = open + 1; else if (this.peek(cursor).kind == "}") { open = open - 1; if (open == 0) break; } cursor = cursor + 1; }
        cursor = cursor + 1; continue;
      }
      if (this.peek(cursor).kind == "=>") return true; if (this.peek(cursor).kind == "(" && this.peek(cursor - 1).kind == "identifier" && this.peek(cursor - 1).endOffset == this.peek(cursor).offset) return false;
      // #369: `Promise<void>=>` llega como `>=` `>` contiguos.
      if ((this.peek(cursor).kind == ">=" || this.peek(cursor).kind == ">>=") && this.peek(cursor+1).kind == ">" && this.peek(cursor+1).offset == this.peek(cursor).endOffset) return true;
      cursor = cursor + 1;
    }
    return false;
  }
  arrow(): number {
    const isAsync: boolean = this.peek(1).kind != "=>" && this.accept("async"); const open: rc<ParserToken> = this.peek(0);
    const result: number = this.add(NodeKind.ArrowFunctionExpression, open, open);
    this.attr(result, AttributeKind.IsAsync, isAsync ? "true" : "false");
    // x => …, sin paréntesis.
    if (!this.check("(")) {
      const name: rc<ParserToken> = this.take(); const param: number = this.add(NodeKind.Parameter, name, name); this.attr(param, AttributeKind.Name, name.lexeme); this.attr(param, AttributeKind.Type, "");
      this.edge(result, EdgeRole.Params, param); this.pendingNames = [name.lexeme]; this.pendingTypes = [""];
    } else this.parametersInto(result, true, false);
    if (this.accept(":")) this.attr(result, AttributeKind.ReturnType, this.typeName());
    this.expect("=>"); this.skipNewlines(); let body: number = -1; const outerReturns: number = this.valueReturns; const outerAsync: boolean = this.asyncBody; this.asyncBody = isAsync;
    if (this.accept("{")) body = this.block(this.previous()); else { body = this.expression(); this.pendingNames = []; this.pendingTypes = []; }
    this.valueReturns = outerReturns; const plain: number = body; if (this.node(body).kind != NodeKind.BlockStatement) this.spareAwait(result, body); this.asyncBody = outerAsync;
    body = this.withPatterns(result, body); if (body != plain) this.dropSpare(result);
    this.edge(result, EdgeRole.Body, body); this.setEnd(result, this.node(body).end); return result;
  }
  // return p() en una función async espera la promesa, como en JavaScript. Si el valor es una promesa
  // solo lo sabe el checker: aquí se le deja un nodo con el que hacer el await (awaitReturned).
  spareAwait(owner: number, value: number): void {
    if (!this.asyncBody || ![NodeKind.CallExpression, NodeKind.MemberCallExpression, NodeKind.NewExpression, NodeKind.IdentifierExpression, NodeKind.MemberExpression, NodeKind.IndexExpression, NodeKind.TernaryExpression].includes(this.node(value).kind) || this.absent(value)) return;
    const spare: number = this.add(NodeKind.BlockStatement, this.node(value).start, this.node(value).end); this.attr(spare, AttributeKind.Form, "spareAwait"); this.edge(owner, EdgeRole.Operand, spare);
  }
  dropSpare(owner: number): void { let kept: AstEdge[] = []; for (const edge of this.node(owner).edges) if (edge.role != EdgeRole.Operand) kept.push(edge); this.nodes[owner].edges = kept; }
  // ¿Empieza la sentencia por ese nodo (quizá entre paréntesis)?
  leading(id: number): boolean {
    if (this.statementAt < 0) return false; let first: number = this.statementAt; while (first < this.tokens.length && this.tokens[first].kind == "(") first = first + 1;
    return this.tokens[first].offset == nodeBegin(this.node(id));
  }
  // Copia de lo que hay a la izquierda de x ??= y para leerlo; -1 si leerlo dos veces haría algo más.
  copyTarget(id: number): number {
    const item: rc<AstNode> = this.node(id); if (![NodeKind.IdentifierExpression, NodeKind.MemberExpression, NodeKind.IndexExpression, NodeKind.LiteralExpression, NodeKind.BinaryExpression, NodeKind.UnaryExpression, NodeKind.TemplateLiteralExpression, NodeKind.TemplatePart].includes(item.kind)) return -1;
    const made: number = this.add(item.kind, item.start, item.end); for (const attribute of item.attributes) this.attr(made, attribute.name, attribute.value);
    for (const edge of item.edges) { const part: number = this.copyTarget(edge.node); if (part < 0) return -1; this.edge(made, edge.role, part); }
    return made;
  }
  bindingOf(id: number, role: EdgeRole): number { for (const edge of this.node(id).edges) if (edge.role == role) return edge.node; return 0; }
  // [a, b[0]] = [b[0], a] y ({ x, y: z } = p), como sentencia: primero se guarda la derecha y después se asigna cada destino.
  unpack(value: number, end: rc<ParserToken>): number {
    const target: number = this.bindingOf(value, EdgeRole.Target); const given: number = this.bindingOf(value, EdgeRole.Value); const at: rc<ParserToken> = this.node(value).start;
    const block: number = this.add(NodeKind.BlockStatement, at, end); const array: boolean = this.node(target).kind == NodeKind.ArrayLiteralExpression; let targets: number[] = []; let keys: string[] = [];
    for (const edge of this.node(target).edges) {
      const item: rc<AstNode> = this.node(edge.node); const place: number = array ? edge.node : this.bindingOf(edge.node, EdgeRole.Value);
      if (item.kind == NodeKind.SpreadElement || ![NodeKind.IdentifierExpression, NodeKind.MemberExpression, NodeKind.IndexExpression].includes(this.node(place).kind)) { this.reportAt(item.start, "E1007: En una asignación con patrón cada destino es una variable, un campo o un índice"); return block; }
      targets.push(place); keys.push(item.get(AttributeKind.Key));
    }
    let plain: boolean = array && this.node(given).kind == NodeKind.ArrayLiteralExpression && this.node(given).edges.length == targets.length;
    for (const edge of this.node(given).edges) if (plain && this.node(edge.node).kind == NodeKind.SpreadElement) plain = false;
    const base: string = "__unpack" + numberToString(value) + "_"; let names: string[] = [];
    if (plain) for (const edge of this.node(given).edges) { names.push(base + numberToString(names.length)); this.edge(block, EdgeRole.Statements, this.keep(names[names.length-1], edge.node, at)); }
    else { this.edge(block, EdgeRole.Statements, this.keep(base, given, at)); this.reshape(target); }
    for (let k: number = 0; k < targets.length; k = k + 1) {
      let read: number = this.hiddenName(plain ? names[k] : base, at);
      if (!plain) {
        const part: number = this.add(array ? NodeKind.IndexExpression : NodeKind.MemberExpression, at, at); this.edge(part, EdgeRole.Object, read);
        if (array) { const index: number = this.add(NodeKind.LiteralExpression, at, at); this.attr(index, AttributeKind.LiteralType, "number"); this.attr(index, AttributeKind.Raw, numberToString(k)); this.edge(part, EdgeRole.Index, index); }
        else { this.attr(part, AttributeKind.Optional, "false"); this.attr(part, AttributeKind.Member, keys[k]); }
        read = part;
      }
      const store: number = this.add(NodeKind.AssignmentExpression, this.node(targets[k]).start, end); this.edge(store, EdgeRole.Target, targets[k]); this.edge(store, EdgeRole.Value, read);
      const line: number = this.add(NodeKind.ExpressionStatement, this.node(targets[k]).start, end); this.edge(line, EdgeRole.Expression, store); this.edge(block, EdgeRole.Statements, line);
    }
    return block;
  }
  // La interfaz que se hizo para { x, y } al leerlo como literal sobra si era un patrón.
  reshape(target: number): void {
    const name: string = "__Lit" + numberToString(target); let kept: number[] = []; for (const item of this.objectTypes) if (this.get(item, AttributeKind.Name) != name) kept.push(item); this.objectTypes = kept;
  }
  // const <nombre> = <valor>
  keep(name: string, value: number, at: rc<ParserToken>): number {
    const made: number = this.add(NodeKind.VariableDeclaration, at, at); this.attr(made, AttributeKind.Name, name); this.attr(made, AttributeKind.Mutable, "false"); this.edge(made, EdgeRole.Initializer, value); return made;
  }
  // r[f(x)] ??= v con r[f(x)] al principio de la sentencia: la clave se calcula antes, una sola vez.
  hoistKey(target: number): void {
    if (this.node(target).kind != NodeKind.IndexExpression || this.statementAt < 0) return;
    let first: number = this.statementAt; while (first < this.tokens.length && this.tokens[first].kind == "(") first = first + 1;
    if (this.tokens[first].offset != nodeBegin(this.node(target)) || this.copyTarget(this.bindingOf(target, EdgeRole.Object)) < 0) return;
    const index: number = this.bindingOf(target, EdgeRole.Index); if (this.copyTarget(index) >= 0) return;
    const name: string = "__key" + numberToString(target); this.hoists.push(this.keep(name, index, this.node(index).start)); const read: number = this.hiddenName(name, this.node(index).start);
    let edges: AstEdge[] = []; for (const edge of this.nodes[target].edges) edges.push(edge.role == EdgeRole.Index ? new AstEdge(EdgeRole.Index, read) : edge); this.nodes[target].edges = edges;
  }
  // x ??= y; como sentencia es solo la asignación.
  statementValue(value: number): number {
    if (this.node(value).kind != NodeKind.UnaryExpression || this.get(value, AttributeKind.Form) != "assigned") return value;
    for (const edge of this.node(value).edges) if (edge.role == EdgeRole.Operand) return edge.node;
    return value;
  }
  assignment(): number {
    const left: number = this.binary(1); let op: rc<ParserToken> = this.peek(0);
    const operators: string[] = ["=", "+=", "-=", "*=", "/=", "%=", "**=", "&=", "|=", "^=", "<<=", ">>=", "??=", "||=", "&&="];
    if (this.binaryKind() == ">>>=") { const first: rc<ParserToken> = this.take(); const second: rc<ParserToken> = this.peek(0); op = new ParserToken(">>>=", ">>>=", first.offset, first.line, first.column, second.endOffset, second.endLine, second.endColumn); }
    else if (!operators.includes(op.kind)) return left;
    this.take(); this.skipNewlines();
    if (!this.enter()) return left;
    // El lado derecho es una expresión completa: x = c ? a : b, f = (): void => {}.
    const right: number = this.expression(); this.leave();
    const kind: NodeKind = this.node(left).kind;
    if (kind == NodeKind.UnaryExpression && this.get(left, AttributeKind.Operator) == "value!") this.report("E1007: No se asigna a un valor con '!': quita el '!'");
    else if (op.kind == "=" && [NodeKind.ArrayLiteralExpression, NodeKind.ObjectLiteralExpression].includes(kind) && this.leading(left)) { }
    else if (kind != NodeKind.IdentifierExpression && kind != NodeKind.MemberExpression && kind != NodeKind.IndexExpression) this.report("E1007: El lado izquierdo de una asignación debe ser una variable, un campo o un índice");
    // x ??= y es x = x ?? y (y lo mismo ||= y &&=).
    if (op.kind == "??=" || op.kind == "||=" || op.kind == "&&=") {
      this.hoistKey(left); const read: number = this.copyTarget(left); if (read < 0) { this.report("A la izquierda de '" + op.kind + "' no puede haber una llamada ni ++: guarda antes esa parte en una constante"); return left; }
      const either: number = this.add(NodeKind.BinaryExpression, this.node(left).start, this.node(right).end); this.attr(either, AttributeKind.Operator, op.kind.slice(0, 2)); this.attr(either, AttributeKind.Form, "assigned"); this.edge(either, EdgeRole.Left, read); this.edge(either, EdgeRole.Right, right);
      const stored: number = this.add(NodeKind.AssignmentExpression, this.node(left).start, this.node(right).end); this.edge(stored, EdgeRole.Target, left); this.edge(stored, EdgeRole.Value, either);
      // Como expresión vale lo guardado, sin undefined: (r[k] ??= []).push(x).
      if (op.kind == "&&=") return stored;
      const kept: number = this.add(NodeKind.UnaryExpression, this.node(left).start, this.node(right).end); this.attr(kept, AttributeKind.Operator, "value!"); this.attr(kept, AttributeKind.Form, "assigned"); this.edge(kept, EdgeRole.Operand, stored); return kept;
    }
    if (op.kind != "=") this.hoistKey(left);
    const result: number = this.add(op.kind == "=" ? NodeKind.AssignmentExpression : NodeKind.CompoundAssignmentExpression, this.node(left).start, this.node(right).end);
    if (op.kind != "=") this.attr(result, AttributeKind.Operator, op.lexeme);
    this.edge(result, EdgeRole.Target, left); this.edge(result, EdgeRole.Value, right); return result;
  }
  binaryKind(): string {
    const first: rc<ParserToken> = this.peek(0); const second: rc<ParserToken> = this.peek(1);
    // #412: >>> son tres > contiguos (los genéricos siguen cerrando con >); > seguido de >>= es >>>=.
    if (first.kind == ">" && second.kind == ">>=" && first.endOffset == second.offset) return ">>>=";
    if (first.kind == ">" && second.kind == ">" && first.endOffset == second.offset && this.peek(2).kind == ">" && second.endOffset == this.peek(2).offset) return ">>>";
    if ((first.kind == "<" || first.kind == ">" || first.kind == "*") && second.kind == first.kind && first.endOffset == second.offset) return first.kind + second.kind;
    return first.kind;
  }
  precedence(kind: string): number {
    if (kind == "??") return 1; if (kind == "||") return 2; if (kind == "&&") return 3;
    if (kind == "==" || kind == "!=") return 4;
    if (kind == "<" || kind == "<=" || kind == ">" || kind == ">=" || kind == "instanceof" || kind == "in") return 5;
    // Precedencia de los operadores bitwise: `|` es el mas bajo, luego `^`,
    // luego `&`, y por ultimo el desplazamiento. Igual que en TypeScript:
    // `a | b & c` es `a | (b & c)`, no `(a | b) & c`.
    if (kind == "|") return 6;
    if (kind == "^") return 7;
    if (kind == "&") return 8;
    if (kind == "<<" || kind == ">>" || kind == ">>>") return 9;
    if (kind == "+" || kind == "-") return 10;
    if (kind == "*" || kind == "/" || kind == "%") return 11;
    if (kind == "**") return 12;
    return 0;
  }
  binary(minimum: number): number {
    let left: number = this.unary(); const operators: string[] = ["&&","||","??","==","!=","<=",">=","+","-","*","/","%","|","&","^","instanceof","in"]; this.continues(operators);
    while (this.precedence(this.binaryKind()) >= minimum) {
      const kind: string = this.binaryKind(); const before: rc<ParserToken> = this.previous(); const op: rc<ParserToken> = this.take(); for (let extra: number = op.kind.length; extra < kind.length; extra = extra + 1) this.take();
      this.skipNewlines();
      if (!this.enter()) return left;
      let right: number = -1;
      if (kind == "instanceof") { const annotation: string = this.typeName(); right = this.add(NodeKind.IdentifierExpression, op, op); this.attr(right, AttributeKind.Name, annotation); }
      // `**` asocia por la derecha: 2 ** 3 ** 2 es 2 ** (3 ** 2).
      else right = this.binary(kind == "**" ? this.precedence(kind) : this.precedence(kind) + 1);
      if (kind == "**" && this.node(left).kind == NodeKind.UnaryExpression && this.node(left).end.offset == before.offset) this.reportAt(op,"E1004: Como en TypeScript, el operando izquierdo de '**' no puede ser una expresión unaria: usa paréntesis, (-a) ** b");
      this.leave(); const parent: number = this.add(NodeKind.BinaryExpression, this.node(left).start, this.node(right).end);
      this.attr(parent, AttributeKind.Operator, kind); if ((kind == "==" || kind == "!=") && op.endOffset - op.offset == 2) this.attr(parent, AttributeKind.Form, "loose");
      this.edge(parent, EdgeRole.Left, left); this.edge(parent, EdgeRole.Right, right); left = parent; this.continues(operators);
    }
    return left;
  }
  // undefined o null: x == null también vale para undefined, x === null no. Igual a == b con los dos vacíos.
  absent(id: number): boolean { return this.node(id).kind == NodeKind.IdentifierExpression && (this.get(id, AttributeKind.Name) == "undefined" || this.get(id, AttributeKind.Name) == "null"); }
  unary(): number {
    const op: rc<ParserToken> = this.peek(0);
    // #240: yield valor dentro de un function* (UnaryExpression con operador yield).
    if (this.generatorBody && op.kind == "identifier" && op.lexeme == "yield") {
      // yield* iterable: entrega uno a uno los valores de otro generador o array.
      this.take(); const delegated: boolean = this.accept("*");
      const result: number = this.add(NodeKind.UnaryExpression, op, op); this.attr(result, AttributeKind.Operator, delegated ? "yield*" : "yield");
      const operand: number = this.expression(); this.edge(result, EdgeRole.Operand, operand); this.setEnd(result, this.node(operand).end); return result;
    }
    if (op.kind == "++" || op.kind == "--") {
      this.take(); this.skipNewlines();
      if (!this.enter()) return this.add(NodeKind.ErrorNode,op,op);
      const target: number = this.unary(); this.leave(); return this.update(target,op,true);
    }
    // #413: <T>x es la forma antigua de x as T (las flechas genéricas <T>(…) => ya se reconocieron antes).
    if (op.kind == "<") {
      this.take(); const annotation: string = this.typeName(); this.closeAngle();
      if (!this.enter()) return this.add(NodeKind.ErrorNode, op, op);
      const operand: number = this.unary(); this.leave();
      const result: number = this.add(NodeKind.AsExpression, op, this.node(operand).end);
      this.attr(result, AttributeKind.TargetType, annotation); this.edge(result, EdgeRole.Expression, operand); return result;
    }
    if (op.kind == "!" || op.kind == "-" || op.kind == "+" || op.kind == "~" || op.kind == "typeof" || op.kind == "await" || (op.kind == "type" && op.lexeme == "void")) {
      this.take(); if (!this.enter()) return this.add(NodeKind.ErrorNode, op, op);
      const operand: number = this.unary(); this.leave();
      const result: number = this.add(op.kind == "await" ? NodeKind.AwaitExpression : NodeKind.UnaryExpression, op, this.node(operand).end);
      if (op.kind != "await") this.attr(result, AttributeKind.Operator, op.lexeme);
      this.edge(result, EdgeRole.Operand, operand); return result;
    }
    let operand: number = this.postfix();
    if ((this.check("++") || this.check("--")) && this.peek(0).line == this.node(operand).end.endLine) operand = this.update(operand,this.take(),false);
    while (this.check("as") || this.check("satisfies")) {
      const op: rc<ParserToken> = this.take();
      // Con algo que no es un literal dentro, `as const` no cambia el valor y su tipo es el de siempre.
      if (op.kind == "as" && this.check("const") && (deduceReturnTypes || inferReturnTypes) && !this.constant(operand)) { this.take(); continue; }
      // #234: `x as const` es `x as <su tipo exacto>`: literales, tuplas y campos readonly.
      const annotation: string = op.kind == "as" && this.accept("const") ? this.constType(operand) : this.typeName();
      const next: rc<ParserToken> = this.peek(0);
      const end: rc<ParserToken> = new ParserToken("", "", next.offset, next.line, next.column, next.offset, next.line, next.column);
      const result: number = this.add(op.kind == "as" ? NodeKind.AsExpression : NodeKind.SatisfiesExpression, this.node(operand).start, end);
      this.attr(result, op.kind == "as" ? AttributeKind.TargetType : AttributeKind.DeclaredType, annotation);
      this.edge(result, op.kind == "as" ? EdgeRole.Expression : EdgeRole.Operand, operand); operand = result;
    }
    return operand;
  }
  constant(id: number): boolean {
    const n: rc<AstNode> = this.node(id); if (n.kind == NodeKind.LiteralExpression) return ["string","number","boolean"].includes(this.get(id, AttributeKind.LiteralType)); if (n.edges.length == 0) return false;
    if (n.kind == NodeKind.ArrayLiteralExpression) { for (const edge of n.edges) if (!this.constant(edge.node)) return false; return true; } if (n.kind != NodeKind.ObjectLiteralExpression) return false;
    for (const edge of n.edges) { const value: number = bindingChildOf(this.node(edge.node), EdgeRole.Value); if (this.node(edge.node).kind != NodeKind.ObjectProperty || value < 0 || !this.constant(value)) return false; } return true;
  }
  // El tipo de `literal as const`: un literal, una tupla de esos tipos o un tipo
  // objeto con los campos readonly. Solo con literales (no variables ni llamadas).
  constType(id: number): string {
    const n: rc<AstNode> = this.node(id);
    if (n.kind == NodeKind.LiteralExpression) {
      const kind: string = this.get(id, AttributeKind.LiteralType);
      if (kind == "string") return "$lit:string=" + escapeLiteralValue(this.get(id, AttributeKind.Value));
      if (kind == "number") return "$lit:number=" + escapeLiteralValue(this.numericText(n.start));
      if (kind == "boolean") return "$lit:boolean=" + this.get(id, AttributeKind.Value);
    }
    if (n.kind == NodeKind.ArrayLiteralExpression) {
      let parts: string[] = []; for (const edge of n.edges) if (edge.role == EdgeRole.Elements) parts.push(this.constType(edge.node));
      if (parts.length == 0) { this.reportAt(n.start, "'as const' sobre un array vacío no tiene tipo"); return "<error>"; }
      // En código de Node, ["a", "b"] as const es un readonly ("a" | "b")[]: se recorre y se indexa con una variable.
      if (deduceReturnTypes || inferReturnTypes) {
        const mark: string = parts[0].slice(0, parts[0].indexOf("=") + 1); let same: boolean = mark == "$lit:string=" || mark == "$lit:number="; let kinds: string[] = [];
        for (const part of parts) { if (!part.startsWith(mark)) same = false; if (!kinds.includes(part)) kinds.push(part); }
        if (same) return "readonly<" + (kinds.length == 1 ? kinds[0] : "(" + kinds.join(" | ") + ")") + "[]>";
      }
      return "[" + parts.join(",") + "]";
    }
    if (n.kind == NodeKind.ObjectLiteralExpression) {
      let names: string[] = []; let types: string[] = []; let optionals: boolean[] = []; let tokens: rc<ParserToken>[] = [];
      for (const edge of n.edges) if (edge.role == EdgeRole.Properties) {
        names.push(this.get(edge.node, AttributeKind.Key)); optionals.push(false); tokens.push(this.node(edge.node).start);
        let value: number = -1; for (const inner of this.node(edge.node).edges) if (inner.role == EdgeRole.Value) value = inner.node;
        types.push(value >= 0 ? this.constType(value) : "<error>");
      }
      return this.objectTypeFrom(names, types, optionals, tokens, n.start, n.end, true);
    }
    this.reportAt(n.start, "'as const' solo admite literales, arrays y objetos de literales");
    return "<error>";
  }
  update(target: number, op: rc<ParserToken>, prefix: boolean): number {
    const kind: NodeKind = this.node(target).kind;
    if (![NodeKind.IdentifierExpression,NodeKind.MemberExpression,NodeKind.IndexExpression].includes(kind)) this.reportAt(op,"El operando de '"+op.lexeme+"' debe ser una variable, campo o índice");
    if (!prefix) this.hoistKey(target);
    const result: number = this.add(NodeKind.UpdateExpression,prefix ? op : this.node(target).start,prefix ? this.node(target).end : op);
    this.attr(result,AttributeKind.Operator,op.lexeme); this.attr(result,AttributeKind.Prefix,prefix ? "true" : "false");
    this.edge(result,EdgeRole.Target,target); return result;
  }
  // A `<` after a member access is a comparison unless the matching `>` is
  // followed by a call: `obj.method<T>(x)` keeps its type arguments, while
  // `obj.field < 5` stays a comparison. Identifiers use the same lookahead.
  genericMethodFollower(): string {
    if (!this.check("<")) return "";
    let depth: number = 0; let parens: number = 0;
    let cursor: number = 0;
    while (this.peek(cursor).kind != "eof") {
      const kind: string = this.peek(cursor).kind;
      if (kind == "<") depth = depth + 1;
      else if (kind == ">") { depth = depth - 1; if (depth == 0) return this.peek(cursor + 1).kind; }
      // #270: un tipo entre paréntesis dentro de los argumentos: f<(A | B)[]>(x).
      else if (kind == "(") parens = parens + 1;
      else if (kind == ")" && parens > 0) parens = parens - 1;
      else if (kind == ";" || kind == "newline" || kind == "{" || kind == "}" || kind == ")") return "";
      cursor = cursor + 1;
    }
    return "";
  }
  genericFollower(): string {
    if (!this.check("<")) return "";
    let depth: number = 0; let cursor: number = 0;
    while (this.peek(cursor).kind != "eof") {
      const kind: string = this.peek(cursor).kind;
      if (kind == "<") depth = depth + 1;
      else if (kind == ">") { depth = depth - 1; if (depth == 0) return this.peek(cursor + 1).kind; }
      // Map<\n  string,\n  number\n>(): la lista repartida en líneas.
      else if (kind == "newline" && (["<",","].includes(this.peek(cursor - 1).kind) || this.peek(cursor + 1).kind == ">")) { cursor = cursor + 1; continue; }
      else if (kind == ";" || kind == "newline" || kind == "=" || kind == "{") return "";
      cursor = cursor + 1;
    }
    return "";
  }
  typeArguments(owner: number): void {
    this.expect("<"); this.skipNewlines();
    while (!this.check(">") && !this.check("eof")) {
      this.attr(owner, AttributeKind.TypeArgument, this.typeName()); this.skipNewlines(); if (!this.accept(",")) break; this.skipNewlines();
    }
    this.closeAngle();
  }
  argumentsInto(owner: number, role: EdgeRole, close: string): void {
    while (!this.check(close) && !this.check("eof")) {
      const before: number = this.current; let value: number = -1;
      if (role != EdgeRole.Elements && this.check("identifier") && this.peek(1).kind == ":") {
        const name: rc<ParserToken> = this.take(); this.take(); const child: number = this.expression();
        value = this.add(NodeKind.NamedArgumentExpression, this.node(child).start, this.node(child).end);
        this.attr(value, AttributeKind.Name, name.lexeme); this.edge(value, EdgeRole.Value, child);
      } else if (this.accept("...")) {
        const child: number = this.expression(); value = this.add(NodeKind.SpreadElement, this.node(child).start, this.node(child).end); this.edge(value, EdgeRole.Expression, child);
      } else value = this.expression();
      this.edge(owner, role, value);
      if (this.current == before || !this.accept(",")) break;
    }
    this.expect(close);
  }
  postfix(): number {
    let result: number = this.primary();
    let scanning: boolean = true;
    while (scanning && !this.check("eof")) {
      if (this.check("(") || (this.node(result).kind == NodeKind.IdentifierExpression && this.genericFollower() == "(")) {
        const parent: number = this.add(NodeKind.CallExpression, this.node(result).start, this.node(result).end);
        // #410: f()(), lista[0](), (cond ? f : g)(): se llama al valor de la expresión.
        if (this.node(result).kind != NodeKind.IdentifierExpression) this.edge(parent, EdgeRole.Expression, result);
        else this.attr(parent, AttributeKind.Callee, this.get(result, AttributeKind.Name));
        if (this.check("<")) this.typeArguments(parent);
        this.expect("("); this.argumentsInto(parent, EdgeRole.Args, ")"); this.setEnd(parent, this.previous());
        if (this.node(result).kind == NodeKind.IdentifierExpression) this.jsonParseType(parent, -1, this.node(result).start);
        result = parent;
      } else if (this.node(result).kind == NodeKind.IdentifierExpression && this.genericFollower() == ".") {
        this.setKind(result, NodeKind.GenericIdentifierExpression); this.typeArguments(result);
      } else if (this.check("!") && this.peek(0).offset == this.previous().endOffset) {
        // valor!: el T de un T | undefined; si no está, el programa termina con un mensaje.
        const mark: rc<ParserToken> = this.take(); const parent: number = this.add(NodeKind.UnaryExpression, this.node(result).start, mark);
        this.attr(parent, AttributeKind.Operator, "value!"); this.edge(parent, EdgeRole.Operand, result); result = parent;
      } else if (this.check("?.") && this.peek(1).kind == "(") {
        // f?.(x): llama solo si f está.
        this.take(); this.take(); const parent: number = this.add(NodeKind.CallExpression, this.node(result).start, this.node(result).end); this.edge(parent, EdgeRole.Expression, result); this.attr(parent, AttributeKind.Optional, "true");
        this.argumentsInto(parent, EdgeRole.Args, ")"); this.setEnd(parent, this.previous()); result = parent;
      } else if (this.check("?.") && this.peek(1).kind == "[") {
        // m?.[i]: el elemento si m está (y si m llega a i). Form lo distingue de un m?.at(i) escrito.
        this.take(); this.take(); const cursor: number = this.expression(); const close: rc<ParserToken> = this.expect("]");
        const parent: number = this.add(NodeKind.MemberCallExpression, this.node(result).start, close); this.edge(parent, EdgeRole.Object, result); this.attr(parent, AttributeKind.Optional, "true"); this.attr(parent, AttributeKind.Method, "at"); this.attr(parent, AttributeKind.Form, "index");
        this.edge(parent, EdgeRole.Args, cursor); result = parent;
      } else if (this.check(".") || this.check("?.") || this.symbolAhead()) {
        const known: boolean = this.check("["); const optional: boolean = !known && this.take().kind == "?.";
        let member: rc<ParserToken> = this.peek(0);
        // Como en TypeScript, tras el punto vale una palabra clave (map.delete, Array.of).
        if (known) member = this.symbolName(); else if (!this.check("identifier") && this.keywordWord(this.peek(0))) member = this.take(); else member = this.expect("identifier");
        const parent: number = this.add(NodeKind.MemberExpression, this.node(result).start, member);
        this.edge(parent, EdgeRole.Object, result); this.attr(parent, AttributeKind.Optional, optional ? "true" : "false");
        if (this.check("<") && this.genericMethodFollower() == "(") this.typeArguments(parent);
        if (this.accept("(")) {
          this.setKind(parent, NodeKind.MemberCallExpression); this.attr(parent, AttributeKind.Method, member.lexeme);
          this.argumentsInto(parent, EdgeRole.Args, ")"); this.setEnd(parent, this.previous());
          this.jsonParseType(parent, result, member);
        } else { this.attr(parent, AttributeKind.Member, member.lexeme); if (this.get(parent, AttributeKind.TypeArgument) != "") this.report("Los argumentos de tipo requieren una llamada"); }
        result = parent;
      } else if (this.accept("[")) {
        const cursor: number = this.expression(); const close: rc<ParserToken> = this.expect("]");
        const parent: number = this.add(NodeKind.IndexExpression, this.node(result).start, close);
        this.edge(parent, EdgeRole.Object, result); this.edge(parent, EdgeRole.Index, cursor); result = parent;
      } else if (this.check("template-start") && this.peek(0).offset == this.node(result).end.endOffset) {
        // #414: tag`a${x}b` es tag(["a", "b"], x): las partes de texto y luego los valores.
        const start: rc<ParserToken> = this.take(); const tagged: number = this.templateLiteral(start);
        const parent: number = this.add(NodeKind.CallExpression, this.node(result).start, this.node(tagged).end);
        if (this.node(result).kind == NodeKind.IdentifierExpression) this.attr(parent, AttributeKind.Callee, this.get(result, AttributeKind.Name)); else this.edge(parent, EdgeRole.Expression, result);
        const strings: number = this.add(NodeKind.ArrayLiteralExpression, start, this.node(tagged).end);
        for (const edge of this.node(tagged).edges) if (edge.role == EdgeRole.Parts) {
          const part: rc<AstNode> = this.node(edge.node); const literal: number = this.add(NodeKind.LiteralExpression, part.start, part.end);
          this.attr(literal, AttributeKind.LiteralType, "string"); this.attr(literal, AttributeKind.Value, part.get(AttributeKind.Value)); this.attr(literal, AttributeKind.Form, "template"); this.edge(strings, EdgeRole.Elements, literal);
        }
        this.edge(parent, EdgeRole.Args, strings);
        for (const edge of this.node(tagged).edges) if (edge.role == EdgeRole.Expressions) this.edge(parent, EdgeRole.Args, edge.node);
        // El template queda vacío y fuera del árbol: sus hijos son ahora de la llamada.
        let none: AstEdge[] = []; this.nodes[tagged].edges = none;
        result = parent;
      } else scanning = false;
    }
    return result;
  }
  templateLiteral(start: rc<ParserToken>): number {
    const result: number = this.add(NodeKind.TemplateLiteralExpression, start, start);
    let scanning: boolean = true;
    while (scanning && !this.check("eof")) {
      if (!this.check("template-text")) { this.report("Se esperaba texto de template"); break; }
      const part: rc<ParserToken> = this.take();
      const segment: number = this.add(NodeKind.TemplatePart, part, part);
      this.attr(segment, AttributeKind.Value, part.lexeme); this.edge(result, EdgeRole.Parts, segment);
      if (!this.accept("interpolation-start")) { scanning = false; }
      else {
        this.skipNewlines();
        if (this.check("interpolation-end")) {
          this.report("La interpolación necesita una expresión");
          const missing: number = this.add(NodeKind.ErrorNode, this.peek(0), this.peek(0)); this.edge(result, EdgeRole.Expressions, missing);
        } else this.edge(result, EdgeRole.Expressions, this.expression());
        this.skipNewlines();
        if (!this.check("interpolation-end")) {
          this.report("Se esperaba fin de interpolación");
          while (!this.check("interpolation-end") && !this.check("template-end") && !this.check("eof")) this.take();
        }
        this.accept("interpolation-end");
      }
    }
    this.setEnd(result, this.expect("template-end")); return result;
  }
  // import("./x") como valor: Promise.resolve({ … }) con lo que exporta el módulo. Los campos los pone
  // el cargador, que es quien conoce el módulo (compiler/modules/loader.ts).
  importExpression(token: rc<ParserToken>): number {
    this.take(); this.skipNewlines();
    if (!this.check("string")) {
      this.report("import() necesita la ruta escrita como un texto: el módulo se incluye al compilar");
      if (!this.check(")")) this.expression(); this.accept(")"); return this.add(NodeKind.ErrorNode, token, token);
    }
    const source: rc<ParserToken> = this.take(); this.skipNewlines(); this.accept(","); this.skipNewlines(); const close: rc<ParserToken> = this.expect(")");
    let local: string = ""; for (let at: number = 0; at < this.importedSources.length; at = at + 1) if (this.importedSources[at].lexeme == source.lexeme) local = "__import" + numberToString(at);
    if (local == "") { local = "__import" + numberToString(this.importedSources.length); this.importedSources.push(source); }
    const module: number = this.add(NodeKind.ObjectLiteralExpression, token, close); this.attr(module, AttributeKind.Form, "module"); this.attr(module, AttributeKind.Underlying, local); this.attr(module, AttributeKind.DeclaredType, "__Module" + local);
    const object: number = this.add(NodeKind.IdentifierExpression, token, token); this.attr(object, AttributeKind.Name, "Promise");
    const result: number = this.add(NodeKind.MemberCallExpression, token, close); this.edge(result, EdgeRole.Object, object); this.attr(result, AttributeKind.Optional, "false"); this.attr(result, AttributeKind.Method, "resolve");
    this.edge(result, EdgeRole.Args, module); return result;
  }
  // { m(x) { … } } es { m: (x) => { … } }. Sin `this`, que en la flecha sería otro.
  literalMethod(start: rc<ParserToken>, isAsync: boolean): number {
    if (this.check("<")) this.report("Un método genérico dentro de un literal de objeto no está soportado: declara una función genérica");
    const result: number = this.add(NodeKind.ArrowFunctionExpression, start, start); this.attr(result, AttributeKind.IsAsync, isAsync ? "true" : "false");
    this.parametersInto(result, true, false); if (this.accept(":")) this.attr(result, AttributeKind.ReturnType, this.typeName());
    const outerReturns: number = this.valueReturns; const outerAsync: boolean = this.asyncBody; this.asyncBody = isAsync; const outerGenerator: boolean = this.generatorBody; this.generatorBody = false;
    const open: rc<ParserToken> = this.expect("{"); const from: number = this.current; let body: number = this.block(open); let depth: number = 0;
    for (let at: number = from; at < this.current; at = at + 1) if (this.tokens[at].kind == "identifier" && this.tokens[at].lexeme == "this") { if (depth == 0) this.reportAt(this.tokens[at], "'this' en un método de un literal de objeto no está soportado\nayuda: usa la variable que guarda el objeto, o una clase"); depth = 1; }
    this.valueReturns = outerReturns; this.asyncBody = outerAsync; this.generatorBody = outerGenerator; body = this.withPatterns(result, body);
    this.edge(result, EdgeRole.Body, body); this.setEnd(result, this.node(body).end); return result;
  }
  primary(): number {
    const token: rc<ParserToken> = this.take();
    if (token.kind == "import" && this.check("(")) return this.importExpression(token);
    if (token.kind == "import" && this.check(".") && this.peek(1).lexeme == "meta" && this.peek(2).kind == "." && this.peek(3).lexeme == "url") {
      // import.meta.url: la dirección de este fichero, que la pone quien lo analiza (compiler/diag/source.ts).
      for (let at: number = 0; at < 4; at = at + 1) this.take();
      const result: number = this.add(NodeKind.LiteralExpression, token, this.previous()); this.attr(result, AttributeKind.LiteralType, "string"); this.attr(result, AttributeKind.Value, ""); this.attr(result, AttributeKind.Form, "import.meta.url"); return result;
    }
    if (token.kind == "template-start") return this.templateLiteral(token);
    // /patrón/flags es new RegExp("patrón", "flags") con el RegExp importado de estatic:regexp.
    if (token.kind == "regex") {
      const close: number = token.lexeme.lastIndexOf("/");
      const result: number = this.add(NodeKind.NewExpression, token, token); this.attr(result, AttributeKind.ClassName, "RegExp");
      const pattern: number = this.add(NodeKind.LiteralExpression, token, token); this.attr(pattern, AttributeKind.LiteralType, "string"); this.attr(pattern, AttributeKind.Value, token.lexeme.slice(1, close));
      const flags: number = this.add(NodeKind.LiteralExpression, token, token); this.attr(flags, AttributeKind.LiteralType, "string"); this.attr(flags, AttributeKind.Value, token.lexeme.slice(close + 1, token.lexeme.length));
      this.edge(result, EdgeRole.Args, pattern); this.edge(result, EdgeRole.Args, flags); return result;
    }
    if (token.kind == "template-error") { this.reportAt(token, token.lexeme); return this.add(NodeKind.ErrorNode, token, token); }
    // #237: 123n → literal bigint con el valor sin la n ni los _.
    if (token.kind == "number" && token.lexeme.endsWith("n")) {
      const result: number = this.add(NodeKind.LiteralExpression, token, token); this.attr(result, AttributeKind.LiteralType, "bigint");
      let digits: string = ""; for (let at: number = 0; at < token.lexeme.length - 1; at = at + 1) if (token.lexeme.charAt(at) != "_") digits = digits + token.lexeme.charAt(at);
      this.attr(result, AttributeKind.Value, digits); return result;
    }
    if (token.kind == "number" || token.kind == "string" || token.kind == "true" || token.kind == "false") {
      const result: number = this.add(NodeKind.LiteralExpression, token, token);
      const annotation: string = token.kind == "number" ? "number" : token.kind == "string" ? "string" : "boolean";
      this.attr(result, AttributeKind.LiteralType, annotation);
      this.attr(result, annotation == "number" ? AttributeKind.Raw : AttributeKind.Value, token.lexeme); return result;
    }
    // #416: arguments (sin una variable que lo tape) es el array de los parámetros de la función que lo contiene.
    if (token.kind == "identifier" && token.lexeme == "arguments" && !this.scopeNames.includes("arguments") && this.argumentOwners.length > 0) {
      const owner: number = this.argumentOwners[this.argumentOwners.length-1]; const result: number = this.add(NodeKind.ArrayLiteralExpression, token, token); this.attr(result, AttributeKind.Form, "arguments");
      for (const edge of this.node(owner).edges) if (edge.role == EdgeRole.Params) {
        const parameter: rc<AstNode> = this.node(edge.node); const name: number = this.add(NodeKind.IdentifierExpression, token, token); this.attr(name, AttributeKind.Name, parameter.get(AttributeKind.Name));
        if (parameter.get(AttributeKind.Variadic) == "true") { const spread: number = this.add(NodeKind.SpreadElement, token, token); this.edge(spread, EdgeRole.Expression, name); this.edge(result, EdgeRole.Elements, spread); }
        else this.edge(result, EdgeRole.Elements, name);
      }
      return result;
    }
    // Una palabra no reservada (type, of…) usada como variable.
    let named: boolean = token.kind == "identifier"; if (!named && token.lexeme != "void") { this.current = this.current - 1; named = this.softName(0); this.current = this.current + 1; }
    if (named && token.lexeme.startsWith("__priv_") && this.check("in")) {
      // #x in obj: ¿es obj de esta clase?
      this.take(); const object: number = this.unary(); const right: number = this.hiddenName(this.classNames[this.classNames.length - 1], token);
      const made: number = this.add(NodeKind.BinaryExpression, token, this.node(object).end); this.attr(made, AttributeKind.Operator, "instanceof"); this.edge(made, EdgeRole.Left, object); this.edge(made, EdgeRole.Right, right); return made;
    }
    if (named && token.lexeme.startsWith("#")) this.reportAt(token, "E1001: '" + token.lexeme + "' es un nombre privado: solo existe dentro de su clase");
    if (named) { const result: number = this.add(NodeKind.IdentifierExpression, token, token); this.attr(result, AttributeKind.Name, token.lexeme); return result; }
    if (token.kind == "(") { const result: number = this.expression(); this.expect(")"); return result; }
    if (token.kind == "[") {
      const result: number = this.add(NodeKind.ArrayLiteralExpression, token, token); this.argumentsInto(result, EdgeRole.Elements, "]"); this.setEnd(result, this.previous()); return result;
    }
    if (token.kind == "{") {
      const result: number = this.add(NodeKind.ObjectLiteralExpression, token, token);
      this.skipNewlines();
      let spreads: number = 0;
      while (!this.check("}") && !this.check("eof")) {
        // #409: { ...origen, campo: v } copia los campos de origen (los posteriores mandan).
        if (this.check("...")) {
          const dots: rc<ParserToken> = this.take(); const child: number = this.expression();
          const spread: number = this.add(NodeKind.SpreadElement, dots, this.node(child).end); this.edge(spread, EdgeRole.Expression, child); this.edge(result, EdgeRole.Properties, spread);
          spreads = spreads + 1; this.skipNewlines(); if (!this.accept(",")) break; this.skipNewlines(); continue;
        }
        // { [clave]: v }: solo en un objeto dinámico (docs/any.md).
        if (this.check("[")) {
          const open: rc<ParserToken> = this.take(); const computed: number = this.expression(); this.skipNewlines(); this.expect("]"); this.expect(":"); this.skipNewlines(); const item: number = this.expression(); const entry: number = this.add(NodeKind.ObjectProperty, open, this.node(item).end);
          this.attr(entry, AttributeKind.Key, ""); this.edge(entry, EdgeRole.Index, computed); this.edge(entry, EdgeRole.Value, item); this.edge(result, EdgeRole.Properties, entry); spreads = spreads + 1; this.skipNewlines(); if (!this.accept(",")) break; this.skipNewlines(); continue;
        }
        // { "X-Clave": v }: una clave entre comillas (sin forma abreviada).
        // { async m() { … } }, y { [clave]: v }: la clave la resuelve el checker si es un literal o un enum.
        const isAsync: boolean = this.check("async") && ![":",",","}","("].includes(this.peek(1).kind); if (isAsync) this.take(); let computed: number = -1; const at: rc<ParserToken> = this.peek(0);
        if (this.check("[") && !this.symbolAhead()) { this.take(); this.skipNewlines(); computed = this.expression(); this.skipNewlines(); this.expect("]"); }
        const quoted: boolean = this.check("string") && computed < 0;
        let key: rc<ParserToken> = at; if (computed < 0) key = quoted ? this.take() : this.symbolAhead() ? this.symbolName() : this.fieldName(); let value: number = -1;
        if (computed >= 0 && this.node(computed).kind == NodeKind.LiteralExpression && this.get(computed, AttributeKind.LiteralType) == "string") { key = new ParserToken("string", this.get(computed, AttributeKind.Value), at.offset, at.line, at.column, at.endOffset, at.endLine, at.endColumn); computed = -1; }
        this.skipNewlines();
        if (this.check("(") || this.check("<")) value = this.literalMethod(at, isAsync);
        else if (quoted || computed >= 0) { this.expect(":"); this.skipNewlines(); value = this.expression(); }
        else if (this.accept(":")) { this.skipNewlines(); value = this.expression(); }
        else { value = this.add(NodeKind.IdentifierExpression, key, key); this.attr(value, AttributeKind.Name, key.lexeme); }
        const property: number = this.add(NodeKind.ObjectProperty, key, this.node(value).end);
        this.attr(property, AttributeKind.Key, computed >= 0 ? "$key$" + numberToString(property) : key.lexeme); this.edge(property, EdgeRole.Value, value); if (computed >= 0) this.edge(property, EdgeRole.Index, computed); this.edge(result, EdgeRole.Properties, property);
        this.skipNewlines();
        if (!this.accept(",")) break;
        this.skipNewlines();
      }
      this.setEnd(result, this.expect("}"));
      // Con spread, la forma sale del origen: el checker la deduce (no hay interfaz sintética).
      if (spreads > 0) return result;
      // #223: sin otro contexto, el literal es de una interfaz sintética cuyos
      // campos tienen el tipo de su valor ($valueof$<nodo>).
      const shape: number = this.add(NodeKind.InterfaceDeclaration, token, this.previous()); const shapeName: string = "__Lit" + numberToString(result);
      this.attr(shape, AttributeKind.Name, shapeName);
      for (const edge of this.node(result).edges) if (edge.role == EdgeRole.Properties) {
        const property: rc<AstNode> = this.node(edge.node); const value: number = bindingChildOf(property, EdgeRole.Value);
        const item: number = this.add(NodeKind.InterfaceField, property.start, property.start); this.attr(item, AttributeKind.Name, property.get(AttributeKind.Key));
        this.attr(item, AttributeKind.Type, "$valueof$" + numberToString(value)); this.attr(item, AttributeKind.Optional, "false"); this.edge(shape, EdgeRole.Fields, item);
      }
      // Deduciendo retornos, un { a, b } de algo genérico puede salir de la función: su interfaz
      // lleva los mismos parámetros de tipo, como la de un tipo { a: A; b: B } escrito.
      let used: string[] = [];
      if (deduceReturnTypes || inferReturnTypes) for (let at: number = this.genericNames.length - 1; at >= 0; at = at - 1) if (!used.includes(this.genericNames[at])) {
        used.push(this.genericNames[at]); const parameter: number = this.add(NodeKind.TypeParameter, token, token); this.attr(parameter, AttributeKind.Name, this.genericNames[at]);
        if (this.genericConstraints[at] != "") this.attr(parameter, AttributeKind.Constraint, this.genericConstraints[at]); this.edge(shape, EdgeRole.TypeParameters, parameter);
      }
      this.objectTypes.push(shape); this.attr(result, AttributeKind.DeclaredType, used.length == 0 ? shapeName : shapeName + "<" + used.join(",") + ">");
      return result;
    }
    if (token.kind == "new") {
      let name: string = this.expect("identifier").lexeme;
      while (this.accept(".")) { if (this.check("default")) name = name + "." + this.take().lexeme; else name = name + "." + this.expect("identifier").lexeme; }
      const result: number = this.add(NodeKind.NewExpression, token, token);
      if (this.accept("<")) {
        let args: string[] = [];
        while (!this.check(">") && !this.check("eof")) { args.push(this.typeName()); this.skipNewlines(); if (!this.accept(",")) break; this.skipNewlines(); }
        this.expect(">"); name = name + "<" + args.join(",") + ">";
      }
      this.attr(result, AttributeKind.ClassName, name); this.expect("("); this.argumentsInto(result, EdgeRole.Args, ")"); this.setEnd(result, this.previous()); return result;
    }
    if (token.kind == "template") this.reportAt(token, "El token template requiere preparación léxica: template-start/text/end e interpolaciones");
    else this.report("E1004: Se esperaba una expresión y se encontró " + this.found() + this.foundArg());
    return this.add(NodeKind.ErrorNode, token, token);
  }
  inspect(): string { return formatAst(this.parseProgram()); }
}

// Formatting an already parsed arena must not run the parser a second time.
function quoteAst(text: string): string {
  let result: string = "\""; const hex: string = "0123456789abcdef";
  for (let i: number = 0; i < text.length; i = i + 1) {
    const c: string = text.charAt(i); const code: number = text.charCodeAt(i);
    if (c == "\"") result = result + "\\\""; else if (c == "\\") result = result + "\\\\";
    else if (code < 32) result = result + "\\u00" + hex.charAt(Math.floor(code / 16)) + hex.charAt(code % 16);
    else result = result + c;
  }
  return result + "\"";
}
function positionAst(offset: number, line: number, column: number): string {
  return "{\"offset\":" + numberToString(offset) + ",\"line\":" + numberToString(line) + ",\"column\":" + numberToString(column) + "}";
}
function spanAst(start: rc<ParserToken>, end: rc<ParserToken>): string {
  return "{\"start\":" + positionAst(start.offset, start.line, start.column) + ",\"end\":" + positionAst(end.endOffset, end.endLine, end.endColumn) + "}";
}
export function formatAst(result: ParseResult): string {
  let output: string[] = ["{\"root\":" + numberToString(result.root) + ",\"nodes\":["]; let separator: string = "";
  for (const item of result.nodes) {
    output.push(separator + "{\"kind\":" + quoteAst(nodeKindName(item.kind)) + ",\"span\":" + spanAst(item.start, item.end) + ",\"attributes\":[");
    let comma: string = "";
    for (const field of item.attributes) { output.push(comma + "{\"name\":" + quoteAst(attributeKindName(field.name)) + ",\"value\":" + quoteAst(field.value) + "}"); comma = ","; }
    output.push("],\"edges\":["); comma = "";
    for (const edge of item.edges) { output.push(comma + "{\"role\":" + quoteAst(edgeRoleName(edge.role)) + ",\"node\":" + numberToString(edge.node) + "}"); comma = ","; }
    output.push("]}"); separator = ",";
  }
  output.push("],\"diagnostics\":["); separator = "";
  for (const diagnostic of result.diagnostics) {
    output.push(separator + "{\"phase\":\"parser\",\"message\":" + quoteAst(diagnostic.message) + ",\"span\":" + spanAst(diagnostic.token, diagnostic.token) + "}"); separator = ",";
  }
  output.push("]}"); return output.join("");
}
export function parseTokens(tokens: rc<ParserToken>[]): ParseResult { let parser: Parser = new Parser(tokens); return parser.parseProgram(); }
export function inspectAst(tokens: rc<ParserToken>[]): string { let parser: Parser = new Parser(tokens); return parser.inspect(); }

// `word` aparece en `text` como identificador completo (no dentro de otro nombre).
export function containsWord(text: string, word: string): boolean {
  let from: number = 0;
  while (true) {
    const at: number = text.indexOf(word, from); if (at < 0) return false;
    const before: number = at > 0 ? text.charCodeAt(at - 1) : 32; const after: number = at + word.length < text.length ? text.charCodeAt(at + word.length) : 32;
    if (!wordCode(before) && !wordCode(after)) return true;
    from = at + 1;
  }
  return false;
}
function wordCode(code: number): boolean { return code >= 128 || (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code == 95 || code == 36; }
function simpleTypeName(text: string): boolean { if (text.length == 0) return false; for (let at: number = 0; at < text.length; at = at + 1) if (!wordCode(text.charCodeAt(at)) || text.charCodeAt(at) == 36) return false; return true; }
function parserWordCode(code: number): boolean { return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code == 95 || code == 36; }
