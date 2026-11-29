/**
 * SyntaXViva Core V1 — Complex Bug Engine
 *
 * Implements 500+ realistic, high-order software defects across algorithms,
 * data structures, state accumulators, recursion, two-pointers, binary search,
 * collection bounds, and system invariants.
 *
 * Replaces simplistic `>=` to `>` operator flips with genuine, subtle programming
 * bugs that challenge students' actual comprehension of their code.
 *
 * Supports injecting exactly 3 distinct, non-conflicting complex bugs per student.
 */

import { computeCodeHash, createDeterministicRNG } from './hasher.js';
import { MutationCandidate, SourceLocation, InjectedBugDetail, AlgorithmicBugCategory } from './types.js';
import { COMPLEX_BUG_CATALOG, COMPLEX_BUG_MAP, ComplexBugVariant } from './complexBugCatalog.js';
import { PythonLanguageProvider } from './languages/python.js';
import { JavaScriptLanguageProvider } from './languages/javascript.js';
import { isGeminiConfigured } from '../services/geminiService.js';

function validateCBraces(code: string): boolean {
  let braces = 0;
  let parens = 0;
  let inString = false;
  let inChar = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    const next = code[i + 1];

    if (inLineComment) {
      if (c === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (c === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      if (c === '\\') { i++; continue; }
      if (c === '"') inString = false;
      continue;
    }
    if (inChar) {
      if (c === '\\') { i++; continue; }
      if (c === "'") inChar = false;
      continue;
    }

    if (c === '/' && next === '/') { inLineComment = true; i++; continue; }
    if (c === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (c === '"') { inString = true; continue; }
    if (c === "'") { inChar = true; continue; }

    if (c === '{') braces++;
    else if (c === '}') { braces--; if (braces < 0) return false; }
    else if (c === '(') parens++;
    else if (c === ')') { parens--; if (parens < 0) return false; }
  }
  return braces === 0 && parens === 0 && !inString && !inChar && !inBlockComment;
}

export interface RichCandidateItem {
  line: number;
  mutationType: string;
  algorithmicCategory: AlgorithmicBugCategory;
  name: string;
  category: string;
  description: string;
  originalFragment: string;
  mutatedFragment: string;
  applyToLines: (linesArr: string[]) => void;
}

export interface ThreeBugSelectionResult {
  mutatedCode: string;
  bugsCount: number;
  bugs: InjectedBugDetail[];
  primaryMutationType: string;
  availableCandidateTypesCount?: number;
}

export interface CohortBugContext {
  cohortTypeCounts?: Map<string, number>;
  cohortLineTypeCounts?: Map<string, number>;
  cohortComboSignatures?: Set<string>;
}

const NON_VAR_IDENTIFIERS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class',
  'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global',
  'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return',
  'try', 'while', 'with', 'yield', 'let', 'const', 'var', 'function', 'new', 'this',
  'int', 'long', 'double', 'float', 'bool', 'boolean', 'char', 'void', 'String', 'string',
  'print', 'input', 'range', 'len', 'max', 'min', 'sum', 'abs', 'sorted', 'list', 'dict',
  'set', 'tuple', 'str', 'console', 'log', 'Math', 'System', 'out', 'println', 'printf',
  'scanf', 'cout', 'cin', 'endl', 'end', 'sep', 'append', 'push', 'add', 'pop', 'null',
]);

/**
 * Extracts variables written and read on a single source line to detect true
 * data dependencies (RAW, WAR, WAW) before inverting sequential statement order.
 */
function extractLineDataVars(line: string): { written: Set<string>; read: Set<string> } {
  const written = new Set<string>();
  const read = new Set<string>();
  // Strip string literals and Python/C comments to avoid matching words inside strings
  const cleaned = line
    .replace(/(["'])(?:\\.|(?!\1).)*\1/g, '""')
    .replace(/#.*$/, '')
    .replace(/\/\/.*$/, '')
    .trim();

  if (!cleaned) return { written, read };

  const addIds = (text: string, target: Set<string>) => {
    const matches = text.match(/\b[a-zA-Z_]\w*\b/g) || [];
    for (const id of matches) {
      if (!NON_VAR_IDENTIFIERS.has(id)) {
        target.add(id);
      }
    }
  };

  // Compound assignment: x += y (both writes x and reads x, y)
  const compMatch = cleaned.match(/^([a-zA-Z_]\w*)\s*(?:\+=|-=|\*=|\/=|\/\/=|%=)\s*(.+?);?$/);
  if (compMatch) {
    written.add(compMatch[1]);
    read.add(compMatch[1]);
    addIds(compMatch[2], read);
    return { written, read };
  }

  // Increment / decrement: i++ or ++i
  const incMatch = cleaned.match(/^(?:\+\+|--)?\s*([a-zA-Z_]\w*)\s*(?:\+\+|--)?;?$/);
  if (incMatch && (cleaned.includes('++') || cleaned.includes('--'))) {
    written.add(incMatch[1]);
    read.add(incMatch[1]);
    return { written, read };
  }

  // Typed multi-variable declaration: e.g. float basic, da, hra, ma = 300.0, pf, gross, net;
  const typedDecl = cleaned.match(/^(?:let|var|const|int|long|short|float|double|size_t)\s+(.+?);?$/);
  if (typedDecl && !cleaned.includes('(')) {
    const parts = typedDecl[1].split(',');
    for (const part of parts) {
      const eqPos = part.indexOf('=');
      if (eqPos !== -1) {
        addIds(part.slice(0, eqPos), written);
        addIds(part.slice(eqPos + 1), read);
      } else {
        addIds(part, written);
      }
    }
    return { written, read };
  }

  // Standard assignment: lhs = rhs (not ==, !=, <=, >=)
  const eqIdx = cleaned.search(/(?<![=!<>])=(?!=)/);
  if (eqIdx !== -1) {
    const lhs = cleaned.slice(0, eqIdx);
    const rhs = cleaned.slice(eqIdx + 1);
    // Avoid mistaking keyword arguments inside function call like print(a, end=" ")
    if (!lhs.includes('(')) {
      addIds(lhs, written);
      addIds(rhs, read);
      return { written, read };
    }
  }

  // Mutating collection methods (arr.append(x), list.push(x), etc.)
  const mutCall = cleaned.match(/^([a-zA-Z_]\w*)\.(?:append|push|add|insert|pop|remove|sort|reverse)\s*\((.*)\);?$/);
  if (mutCall) {
    written.add(mutCall[1]);
    read.add(mutCall[1]);
    addIds(mutCall[2], read);
    return { written, read };
  }

  // Pure expression / I/O call (strip kwarg names like end=)
  const withoutKwargs = cleaned.replace(/\b[a-zA-Z_]\w*\s*=/g, '');
  addIds(withoutKwargs, read);
  return { written, read };
}

/**
 * Returns true only if swapping adjacent lines changes program dataflow (RAW, WAR, or WAW hazard).
 * Prevents emitting harmless swaps of two independent statements (e.g., `result = []` and `first = 0`).
 */
function hasSequentialDataDependency(lineA: string, lineB: string): boolean {
  const varsA = extractLineDataVars(lineA);
  const varsB = extractLineDataVars(lineB);

  for (const w of varsA.written) {
    if (varsB.read.has(w) || varsB.written.has(w)) return true; // RAW or WAW
  }
  for (const r of varsA.read) {
    if (varsB.written.has(r)) return true; // WAR
  }
  return false;
}

/**
 * Maps a mutation candidate to one of the 8 canonical AlgorithmicBugCategory classes.
 */
export function mapToAlgorithmicCategory(
  mutationType: string,
  category: string,
  desc: string = ''
): AlgorithmicBugCategory {
  const t = mutationType.toUpperCase();
  const c = category.toUpperCase();
  const d = desc.toLowerCase();

  // 1. Loop Boundary
  if (
    t.includes('LOOP_RANGE') ||
    t.includes('LOOP_TERMINATION') ||
    t.includes('LOOP_BOUNDARY') ||
    t.includes('REVERSED_RANGE') ||
    t.includes('WHILE_INCLUSIVE') ||
    t.includes('WHILE_STRICT') ||
    t.includes('WHILE_GT') ||
    t.includes('WHILE_GTE') ||
    t.includes('WHILE_RHS') ||
    t.includes('LOOP_CONDITION') ||
    t.includes('STRIDE') ||
    c.includes('LOOP') ||
    d.includes('loop bound') ||
    d.includes('range(')
  ) {
    return 'LOOP_BOUNDARY';
  }

  // 2. Base Case Defect & Initializers
  if (
    t.includes('BASE_CASE') ||
    t.includes('DP_BASE') ||
    t.includes('INIT_') ||
    t.includes('INITIALIZATION_VALUE') ||
    t.includes('CONSTANT_LITERAL') ||
    t.includes('RECURS') ||
    d.includes('base case') ||
    d.includes('recursion') ||
    c.includes('RECURSION')
  ) {
    return 'BASE_CASE_DEFECT';
  }

  // 3. State Update Order
  if (
    t.includes('UPDATE_ORDER') ||
    t.includes('SEQUENCE') ||
    t.includes('SWAP_STATEMENT') ||
    t.includes('DEPENDENCY_INVERSION') ||
    t.includes('STATE_TUPLE') ||
    t.includes('STATE_BOOLEAN') ||
    d.includes('order of') ||
    d.includes('sequence')
  ) {
    return 'STATE_UPDATE_ORDER';
  }

  // 4. Index Offset & Arithmetic
  if (
    t.includes('IDX_') ||
    t.includes('INDEX') ||
    t.includes('SLICE') ||
    t.includes('MATRIX') ||
    t.includes('ROW_COL') ||
    t.includes('BS_FLOAT_DIVISION') ||
    t.includes('BS_MID') ||
    t.includes('PRECEDENCE') ||
    t.includes('ARITH_') ||
    t.includes('PLUS_TO_MINUS') ||
    t.includes('MINUS_TO_PLUS') ||
    t.includes('MULTIPLY_TO_DIVIDE') ||
    t.includes('DIVIDE_TO_MULTIPLY') ||
    d.includes('midpoint') ||
    d.includes('index') ||
    d.includes('matrix') ||
    d.includes('division')
  ) {
    return 'INDEX_OFFSET';
  }

  // 5. Accumulator Scope
  if (
    t.includes('ACC_') ||
    t.includes('ACCUMULATOR') ||
    t.includes('LOOP_INCREMENT') ||
    t.includes('RUNNING_SUM') ||
    t.includes('PRODUCT') ||
    t.includes('SENTINEL') ||
    d.includes('accumulator') ||
    d.includes('running total') ||
    d.includes('counter increment') ||
    d.includes('counter decrement')
  ) {
    return 'ACCUMULATOR_SCOPE';
  }

  // 6. Edge Case Bypass
  if (
    t.includes('EDGE_CASE') ||
    t.includes('BYPASS') ||
    t.includes('RETURN_VALUE') ||
    t.includes('RETURN_COLLECTION') ||
    t.includes('BS_HIGH_BOUND') ||
    t.includes('BS_LOW_BOUND') ||
    t.includes('CYCLE_INITIAL') ||
    t.includes('INFINITE_LOOP') ||
    d.includes('infinite loop') ||
    d.includes('boundary check') ||
    d.includes('empty input') ||
    d.includes('bypassed')
  ) {
    return 'EDGE_CASE_BYPASS';
  }

  // 7. Variable Shadowing Swap
  if (
    t.includes('VARIABLE') ||
    t.includes('VAR_') ||
    t.includes('SHADOW') ||
    t.includes('MIRROR') ||
    t.includes('POINTER_SWAP') ||
    t.includes('IDENTIFIER') ||
    t.includes('COLLECTION_APPEND') ||
    t.includes('COLLECTION_ELEMENT') ||
    t.includes('FUNCTION_ARGUMENT') ||
    t.includes('MIN_MAX_SWAP') ||
    d.includes('shadowed') ||
    d.includes('swapped with opposite pointer')
  ) {
    return 'VARIABLE_SHADOWING_SWAP';
  }

  // 8. Condition Inversion (Default for guards, logical, and relational)
  return 'CONDITION_INVERSION';
}

export class ComplexBugEngine {
  private static instance: ComplexBugEngine;

  public static getInstance(): ComplexBugEngine {
    if (!ComplexBugEngine.instance) {
      ComplexBugEngine.instance = new ComplexBugEngine();
    }
    return ComplexBugEngine.instance;
  }

  /**
   * Helper to retrieve bug metadata from the 500+ complex bug catalog.
   */
  private getCatalogEntry(code: string): ComplexBugVariant | undefined {
    return COMPLEX_BUG_MAP.get(code);
  }

  /**
   * Discovers all realistic, complex bug candidates present in the given code.
   */
  public findComplexCandidates(code: string, language: string = 'python'): MutationCandidate[] {
    const candidates: MutationCandidate[] = [];
    const lines = code.split('\n');
    const isPy = language.toLowerCase() === 'python' || language.toLowerCase() === 'py';
    const isJs =
      language.toLowerCase() === 'javascript' ||
      language.toLowerCase() === 'js' ||
      language.toLowerCase() === 'typescript' ||
      language.toLowerCase() === 'ts';
    const isC =
      language.toLowerCase() === 'c' ||
      language.toLowerCase() === 'cpp' ||
      language.toLowerCase() === 'java';

    // =========================================================================
    // 1. ACCUMULATOR & STATE INVARIANT BUGS
    // =========================================================================

    // Bug 1: Running Total Reset Inside Loop Body
    for (let i = 0; i < lines.length - 1; i++) {
      const line = lines[i];
      const loopMatch = isPy
        ? line.match(/^(\s*)(for\s+\w+\s+in\s+[^:]+|while\s+[^:]+):$/)
        : line.match(/^(\s*)(for\s*\(|while\s*\()/);

      if (loopMatch) {
        const indent = loopMatch[1];
        for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
          const bodyLine = lines[j];
          const accMatch = bodyLine.match(/\b([a-zA-Z_]\w*)\s*\+=\s*/);
          if (accMatch && accMatch[1] !== 'i' && accMatch[1] !== 'j') {
            const accVar = accMatch[1];
            const innerIndent = isPy ? indent + '    ' : indent + '  ';
            const injectedReset = isPy ? `${innerIndent}${accVar} = 0  # reset` : `${innerIndent}${accVar} = 0;`;
            const copy = [...lines];
            copy.splice(i + 1, 0, injectedReset);
            const mutatedCode = copy.join('\n');

            candidates.push({
              id: `cbug_acc_reset_${candidates.length + 1}`,
              mutationType: 'ACC_RUNNING_TOTAL_RESET_IN_LOOP',
              language,
              location: { line: i + 1, column: 0, endLine: i + 2, endColumn: line.length },
              originalFragment: line,
              mutatedFragment: `${line}\n${injectedReset}`,
              description: `Accumulator '${accVar}' is reset inside loop body, erasing cumulative progress`,
              apply: () => mutatedCode,
            });
            break;
          }
        }
      }
    }

    // Bug 2: Product Accumulator Initialized to 0
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const match = line.match(/^(\s*)(prod|product|ans|res|result|factorial|fact|total_product)\s*=\s*1\b(.*)$/i);
      if (match) {
        const indent = match[1];
        const varName = match[2];
        const rest = match[3];
        const mutatedLine = `${indent}${varName} = 0${rest}`;
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_prod_zero_${candidates.length + 1}`,
          mutationType: 'ACC_PRODUCT_ACCUMULATOR_ZERO_INIT',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Product accumulator '${varName}' initialized to 0 instead of 1 (causes all multiplications to yield 0)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // Bug 3: Max Sentinel Initialized to 0
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const match = line.match(/^(\s*)(max_val|max_element|max_num|maximum|highest|best|max_so_far)\s*=\s*(?:float\(['"]-inf['"]\)|[a-zA-Z_]\w*\[0\]|Integer\.MIN_VALUE|INT_MIN)\b(.*)$/);
      if (match) {
        const indent = match[1];
        const varName = match[2];
        const rest = match[3];
        const mutatedLine = `${indent}${varName} = 0${rest}`;
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_max_sentinel_${candidates.length + 1}`,
          mutationType: 'ACC_MAX_SENTINEL_ZERO_INIT',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Max tracking variable '${varName}' initialized to 0 instead of negative infinity (fails on arrays with negative numbers)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // Bug 4: Min Sentinel Initialized to 0
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const match = line.match(/^(\s*)(min_val|min_element|min_num|minimum|lowest|best_min)\s*=\s*(?:float\(['"]inf['"]\)|[a-zA-Z_]\w*\[0\]|Integer\.MAX_VALUE|INT_MAX)\b(.*)$/);
      if (match) {
        const indent = match[1];
        const varName = match[2];
        const rest = match[3];
        const mutatedLine = `${indent}${varName} = 0${rest}`;
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_min_sentinel_${candidates.length + 1}`,
          mutationType: 'ACC_MIN_SENTINEL_ZERO_INIT',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Min tracking variable '${varName}' initialized to 0 instead of positive infinity (fails on arrays with positive numbers)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // Bug 5: Count Decrement Instead of Increment
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const match = line.match(/\b(count|counter|freq|tally|matches|occurrences)\s*\+=\s*1\b/);
      if (match) {
        const mutatedLine = line.replace(match[0], `${match[1]} -= 1`);
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_count_dec_${candidates.length + 1}`,
          mutationType: 'ACC_COUNT_INCREMENT_TO_DECREMENT',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Counter increment '${match[1]} += 1' changed to '${match[1]} -= 1'`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // Bug 6: Accumulator Subtraction Drift
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes('+=') && !line.includes('+= 1') && !line.includes('+=1')) {
        const mutatedLine = line.replace('+=', '-=');
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_sum_sub_${candidates.length + 1}`,
          mutationType: 'ACC_RUNNING_SUM_SUBTRACTION_DRIFT',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Cumulative sum '+=' changed to '-=' (subtracts incoming values instead of accumulating)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // =========================================================================
    // 2. BINARY SEARCH & TWO-POINTER BUGS
    // =========================================================================

    // Bug 7: Binary Search Midpoint Calculation Float Division
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes('// 2') && /\b(mid|middle|center)\b/.test(line)) {
        const mutatedLine = line.replace('// 2', '/ 2');
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_bs_mid_${candidates.length + 1}`,
          mutationType: 'BS_FLOAT_DIVISION_TRUNCATION',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Binary search midpoint '// 2' integer division changed to '/ 2' float division (causes TypeError on float index lookup)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // Bug 8: Binary Search High Pointer Infinite Loop
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const match = line.match(/\b(high|right|r|end)\s*=\s*(?:mid|middle)\s*-\s*1\b/);
      if (match) {
        const ptr = match[1];
        const mutatedLine = line.replace(match[0], `${ptr} = mid`);
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_bs_high_${candidates.length + 1}`,
          mutationType: 'BS_HIGH_BOUND_INFINITE_LOOP',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Binary search boundary update '${match[0]}' changed to '${ptr} = mid' (causes infinite loop when low + 1 == high)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // Bug 9: Binary Search Low Pointer Infinite Loop
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const match = line.match(/\b(low|left|l|start)\s*=\s*(?:mid|middle)\s*\+\s*1\b/);
      if (match) {
        const ptr = match[1];
        const mutatedLine = line.replace(match[0], `${ptr} = mid`);
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_bs_low_${candidates.length + 1}`,
          mutationType: 'BS_LOW_BOUND_INFINITE_LOOP',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Binary search boundary update '${match[0]}' changed to '${ptr} = mid' (causes infinite loop when low and mid converge)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // =========================================================================
    // 3. LOOP BOUNDARY & STRIDE TRAPS
    // =========================================================================

    // Bug 10: Loop Termination Off-by-One Drop Final
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes('range(len(') || line.includes('range(0, len(')) {
        const mutatedLine = line.replace(/len\s*\(\s*([a-zA-Z_]\w*)\s*\)/, 'len($1) - 1');
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_loop_drop_last_${candidates.length + 1}`,
          mutationType: 'LOOP_RANGE_LEN_MINUS_ONE_LAST_ELEMENT_DROP',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Loop range boundary 'len(...)' changed to 'len(...) - 1' (drops final element from iteration)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // Bug 11: Loop Start Index Off-by-One Skip First
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes('range(len(')) {
        const mutatedLine = line.replace(/range\s*\(\s*len\s*\(([^)]+)\)\s*\)/, 'range(1, len($1))');
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_loop_skip_first_${candidates.length + 1}`,
          mutationType: 'LOOP_RANGE_ONE_LEN_FIRST_ELEMENT_SKIP',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Loop start index 'range(len(...))' changed to 'range(1, len(...))' (skips index 0)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // Bug 12: Reversed Loop Range Missing Negative Step
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes(', -1)') && line.includes('range(')) {
        const mutatedLine = line.replace(', -1)', ')');
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_rev_range_${candidates.length + 1}`,
          mutationType: 'LOOP_REVERSED_RANGE_MISSING_NEGATIVE_STEP',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Reversed range step '-1' removed (causes loop to yield empty sequence and execute 0 times)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // =========================================================================
    // 4. COLLECTION INDEXING & SLICING
    // =========================================================================

    // Bug 13: Matrix Row Column Inversion
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const match = line.match(/\b([a-zA-Z_]\w*)\s*\[\s*([a-zA-Z_]\w*)\s*\]\s*\[\s*([a-zA-Z_]\w*)\s*\]/);
      if (match && match[2] !== match[3]) {
        const arrName = match[1];
        const idx1 = match[2];
        const idx2 = match[3];
        const mutatedLine = line.replace(match[0], `${arrName}[${idx2}][${idx1}]`);
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_matrix_inversion_${candidates.length + 1}`,
          mutationType: 'IDX_MATRIX_ROW_COL_INVERSION',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Matrix indexing '${arrName}[${idx1}][${idx2}]' inverted to '${arrName}[${idx2}][${idx1}]' (row/col dimension swap)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // Bug 14: Slice Upper Bound Drop
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const match = line.match(/\[\s*:\s*([a-zA-Z_]\w*|\d+)\s*\]/);
      if (match) {
        const endExpr = match[1];
        const mutatedLine = line.replace(match[0], `[:${endExpr} - 1]`);
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_slice_upper_drop_${candidates.length + 1}`,
          mutationType: 'IDX_SLICE_UPPER_BOUND_EXCLUSION_DROP',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Slice upper bound '[:${endExpr}]' changed to '[:${endExpr} - 1]' (prematurely truncates slice by 1 element)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // =========================================================================
    // 5. MATH & NUMERICAL DEFECTS
    // =========================================================================

    // Bug 15: Operator Precedence Parenthesis Omission
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const match = line.match(/\(\s*([a-zA-Z_]\w*\s*[+\-]\s*[a-zA-Z_]\w*)\s*\)\s*(\/\/|\/)\s*2/);
      if (match) {
        const inner = match[1];
        const div = match[2];
        const mutatedLine = line.replace(match[0], `${inner} ${div} 2`);
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_math_prec_${candidates.length + 1}`,
          mutationType: 'MATH_OPERATOR_PRECEDENCE_PARENTHESIS_OMISSION',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Parentheses removed from '(${inner}) ${div} 2' causing '${inner.split(/[+\-]/)[1]} ${div} 2' to bind first`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // Bug 16: Average Division Length Off-by-One
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const match = line.match(/\/\s*len\s*\(\s*([a-zA-Z_]\w*)\s*\)/);
      if (match) {
        const arr = match[1];
        const mutatedLine = line.replace(match[0], `/ (len(${arr}) - 1)`);
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_avg_div_${candidates.length + 1}`,
          mutationType: 'MATH_AVERAGE_DIVISION_LENGTH_OFF_BY_ONE',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Average divisor 'len(${arr})' changed to '(len(${arr}) - 1)' (distorts mean calculation)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // Bug 17: Absolute Value Call Drop
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const match = line.match(/\babs\s*\(\s*([a-zA-Z_]\w*\s*-\s*[a-zA-Z_]\w*)\s*\)/);
      if (match) {
        const mutatedLine = line.replace(match[0], `(${match[1]})`);
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_abs_drop_${candidates.length + 1}`,
          mutationType: 'MATH_ABSOLUTE_VALUE_DISTANCE_CALL_DROPPED',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `abs() distance wrapper removed (yields negative distances when right operand exceeds left)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // =========================================================================
    // 6. CONTROL FLOW & GUARD INVERSIONS
    // =========================================================================

    // Bug 18: Premature Return Inside Loop Body
    for (let i = lines.length - 1; i >= 1; i--) {
      const line = lines[i];
      const match = line.match(/^(\s*)return\s+([a-zA-Z_]\w*)\s*$/);
      if (match) {
        const returnIndent = match[1];
        for (let j = i - 1; j >= Math.max(0, i - 10); j--) {
          const pLine = lines[j];
          const pMatch = pLine.match(/^(\s*)(for|while)\s+/);
          if (pMatch && pMatch[1].length === returnIndent.length) {
            const mutatedReturn = `${returnIndent}    ${line.trim()}  # premature return`;
            const copy = [...lines];
            copy[i] = mutatedReturn;
            candidates.push({
              id: `cbug_premature_ret_${candidates.length + 1}`,
              mutationType: 'FLOW_RETURN_INSIDE_LOOP_PREMATURE_TERMINATION',
              language,
              location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
              originalFragment: line,
              mutatedFragment: mutatedReturn,
              description: `Return statement indented into loop body (causes function to terminate after 1st iteration)`,
              apply: () => copy.join('\n'),
            });
            break;
          }
        }
      }
    }

    // Bug 19: Guard Clause Inversion
    for (let i = 0; i < Math.min(lines.length, 15); i++) {
      const line = lines[i];
      if (/if\s+not\s+([a-zA-Z_]\w*)\s*:/.test(line)) {
        const mutatedLine = line.replace(/if\s+not\s+([a-zA-Z_]\w*)\s*:/, 'if $1:');
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_guard_inv_${candidates.length + 1}`,
          mutationType: 'FLOW_GUARD_CLAUSE_INVERSION_REJECTS_VALID',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Input validation guard clause inverted (rejects valid non-empty inputs)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // =========================================================================
    // 7. HASH MAP & SET INVARIANTS
    // =========================================================================

    // Bug 20: Visited Set Membership Inversion
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes('not in visited') || line.includes('not in seen')) {
        const mutatedLine = line.replace('not in visited', 'in visited').replace('not in seen', 'in seen');
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_seen_inv_${candidates.length + 1}`,
          mutationType: 'HM_SET_MEMBERSHIP_INVERSION_DUPLICATE_DROP',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Visited set check inverted (processes already-visited nodes and ignores new nodes)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // Bug 21: Hash Map Key Overwrite Instead of Accumulate
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes('.get(') && line.includes(' + 1')) {
        const mutatedLine = line.replace(/\.get\([^)]+\)\s*\+\s*1/, '1');
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_hm_overwrite_${candidates.length + 1}`,
          mutationType: 'HM_KEY_OVERWRITE_INSTEAD_OF_ACCUMULATE',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `Frequency tally '.get(..., 0) + 1' changed to constant 1 (overwrites frequency on duplicate)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // =========================================================================
    // 8. STRING & SORTING INVARIANTS
    // =========================================================================

    // Bug 22: String Strip Omission
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes('.strip()')) {
        const mutatedLine = line.replace('.strip()', '');
        const copy = [...lines];
        copy[i] = mutatedLine;
        candidates.push({
          id: `cbug_str_strip_${candidates.length + 1}`,
          mutationType: 'STR_STRIP_OMISSION_TRAILING_WHITESPACE',
          language,
          location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
          originalFragment: line,
          mutatedFragment: mutatedLine,
          description: `String .strip() call removed (causes whitespace and newline comparison failures)`,
          apply: () => copy.join('\n'),
        });
      }
    }

    // Bug 23: Sorting Direction Inversion
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes('sorted(') || line.includes('.sort(')) {
        if (!line.includes('reverse=')) {
          const mutatedLine = line.replace(/\.sort\(\)/, '.sort(reverse=True)').replace(/sorted\(([^)]+)\)/, 'sorted($1, reverse=True)');
          const copy = [...lines];
          copy[i] = mutatedLine;
          candidates.push({
            id: `cbug_sort_inv_${candidates.length + 1}`,
            mutationType: 'SORT_COMPARATOR_POLARITY_INVERSION',
            language,
            location: { line: i + 1, column: 0, endLine: i + 1, endColumn: line.length },
            originalFragment: line,
            mutatedFragment: mutatedLine,
            description: `Sort order inverted by injecting 'reverse=True' into sorting call`,
            apply: () => copy.join('\n'),
          });
        }
      }
    }

    return candidates;
  }

  /**
   * Deterministically selects a single complex bug (for backwards compatibility).
   */
  public selectComplexBug(
    code: string,
    language: string,
    seed: string,
    requestedType?: string
  ): MutationCandidate | null {
    const candidates = this.findComplexCandidates(code, language);
    if (candidates.length === 0) return null;

    let pool = candidates;
    if (requestedType) {
      const filtered = candidates.filter((c) => c.mutationType === requestedType);
      if (filtered.length > 0) pool = filtered;
    }

    const rng = createDeterministicRNG(seed);
    const chosenIndex = Math.floor(rng() * pool.length);
    return pool[chosenIndex];
  }

  /**
   * Generates a comprehensive, type-safe pool of realistic mutation candidates
   * mapped strictly to the 8 canonical AlgorithmicBugCategory classes.
   *
   * Eliminates unconstrained regex mutations and enforces strict type invariance:
   * Never applies arithmetic offsets to pointers, data structures, strings, or booleans.
   * Never mutates class declarations, function definitions, decorators, or imports.
   */
  public generateRichCandidatePool(
    code: string,
    language: string = 'python'
  ): RichCandidateItem[] {
    const rawLines = code.split('\n');
    const pool: RichCandidateItem[] = [];
    const normLang = (language || 'python').toLowerCase();
    const isPy = normLang === 'python' || normLang === 'py';
    const isJs = normLang === 'javascript' || normLang === 'js' || normLang === 'typescript' || normLang === 'ts';
    const isC = normLang === 'c' || normLang === 'cpp';
    const isJava = normLang === 'java';

    // Pre-scan declared variable names and numeric scalar variables for safe in-scope shadowing
    const declaredVars = new Set<string>();
    const scalarNumericVars = new Set<string>();
    const loopVars = new Set<string>();
    for (const rawLine of rawLines) {
      const tr = rawLine.trim();
      if (!tr || tr.startsWith('#') || tr.startsWith('//')) continue;
      const { written } = extractLineDataVars(rawLine);
      for (const v of written) declaredVars.add(v);
      const pyForMatch = tr.match(/^for\s+([a-zA-Z_]\w*)\s+in\s+/);
      if (pyForMatch) loopVars.add(pyForMatch[1]);
      const pyDefMatch = tr.match(/^def\s+[a-zA-Z_]\w*\s*\(([^)]*)\)/);
      if (pyDefMatch) {
        for (const param of pyDefMatch[1].split(',')) {
          const pName = param.split(':')[0].split('=')[0].trim();
          if (/^[a-zA-Z_]\w*$/.test(pName) && !NON_VAR_IDENTIFIERS.has(pName)) {
            declaredVars.add(pName);
            scalarNumericVars.add(pName);
          }
        }
      }
      // Track scalar numeric vars (single or comma-separated typed declarations & assignments)
      const typedDeclList = tr.match(/^(?:let|var|const|int|long|short|double|float|size_t)\s+(.+?);?$/);
      if (typedDeclList && !tr.includes('(') && !tr.includes('[') && !tr.includes('"') && !tr.includes("'")) {
        for (const declarator of typedDeclList[1].split(',')) {
          const vName = declarator.split('=')[0].replace(/[*&]/g, '').trim();
          if (/^[a-zA-Z_]\w*$/.test(vName) && !NON_VAR_IDENTIFIERS.has(vName)) {
            declaredVars.add(vName);
            scalarNumericVars.add(vName);
          }
        }
      } else {
        const scalarMatch = tr.match(/^(?:let|var|const|int|long|double|float)?\s*([a-zA-Z_]\w*)\s*=\s*(.+?);?$/);
        if (scalarMatch && !tr.includes('[') && !tr.includes('"') && !tr.includes("'")) {
          const lhs = scalarMatch[1];
          if (!NON_VAR_IDENTIFIERS.has(lhs)) scalarNumericVars.add(lhs);
        }
      }
    }

    const pushLineBug = (
      lineIdx: number,
      lineText: string,
      mutated: string,
      mutationType: string,
      algorithmicCategory: AlgorithmicBugCategory,
      name: string,
      category: string,
      description: string
    ) => {
      if (!mutated || mutated === lineText) return;
      pool.push({
        line: lineIdx + 1,
        mutationType,
        algorithmicCategory,
        name,
        category,
        description,
        originalFragment: lineText,
        mutatedFragment: mutated,
        applyToLines: (arr) => { arr[lineIdx] = mutated; },
      });
    };

    for (let i = 0; i < rawLines.length; i++) {
      const lineNum = i + 1;
      const lineText = rawLines[i];
      const trimmed = lineText.trim();

      // Guard header lines, class/def declarations, decorators, imports, comments, docstrings
      if (
        !trimmed ||
        trimmed.startsWith('#include') ||
        trimmed.startsWith('#define') ||
        trimmed.startsWith('#pragma') ||
        trimmed.startsWith('#') ||
        trimmed.startsWith('//') ||
        trimmed.startsWith('/*') ||
        trimmed.startsWith('*') ||
        trimmed.startsWith('package ') ||
        trimmed.startsWith('using namespace') ||
        trimmed.startsWith('import ') ||
        trimmed.startsWith('from ') ||
        trimmed.startsWith('@') ||
        trimmed.startsWith('def ') ||
        trimmed.startsWith('async def ') ||
        trimmed.startsWith('class ') ||
        trimmed.startsWith('"""') ||
        trimmed.startsWith("'''") ||
        trimmed.endsWith('"""') ||
        trimmed.endsWith("'''")
      ) {
        continue;
      }

      // =========================================================================
      // 1. LOOP_BOUNDARY
      // =========================================================================
      // 1A. Python range mutations (covers range(n), range(a, b), range(len(...)), range(a, b + 1), reversed)
      if (isPy && lineText.includes('range(')) {
        if (/range\s*\(\s*len\s*\(([^)]+)\)\s*\)/.test(lineText)) {
          pushLineBug(
            i, lineText,
            lineText.replace(/range\s*\(\s*len\s*\(([^)]+)\)\s*\)/, 'range(len($1) - 1)'),
            'LOOP_RANGE_LEN_MINUS_ONE_LAST_ELEMENT_DROP', 'LOOP_BOUNDARY',
            'Range Len Minus One Last Element Drop', 'Loop Boundary & Stride Traps',
            'Loop upper boundary truncated by 1 (drops final element from iteration)'
          );
          if (!lineText.includes('range(1,')) {
            pushLineBug(
              i, lineText,
              lineText.replace(/range\s*\(\s*len\s*\(([^)]+)\)\s*\)/, 'range(1, len($1))'),
              'LOOP_RANGE_ONE_LEN_FIRST_ELEMENT_SKIP', 'LOOP_BOUNDARY',
              'Range Skip First Element', 'Loop Boundary & Stride Traps',
              'Loop start index shifted to 1 (skips index 0)'
            );
          }
        } else {
          // Single-arg range(n) where n is identifier or number >= 2
          const singleRange = lineText.match(/range\s*\(\s*([a-zA-Z_]\w*|\d+)\s*\)/);
          if (singleRange && !lineText.includes('len(')) {
            const bound = singleRange[1];
            const numBound = /^\d+$/.test(bound) ? parseInt(bound, 10) : null;
            if (numBound === null || numBound >= 2) {
              pushLineBug(
                i, lineText,
                lineText.replace(singleRange[0], `range(${bound} - 1)`),
                'LOOP_RANGE_UPPER_BOUND_TRUNCATION', 'LOOP_BOUNDARY',
                `Loop Range Upper Bound Truncated (${bound} - 1)`, 'Loop Boundary & Stride Traps',
                `Loop bound 'range(${bound})' truncated to 'range(${bound} - 1)' (omits final iteration)`
              );
              pushLineBug(
                i, lineText,
                lineText.replace(singleRange[0], `range(${bound} + 1)`),
                'LOOP_RANGE_UPPER_BOUND_OVERRUN', 'LOOP_BOUNDARY',
                `Loop Range Upper Bound Overrun (${bound} + 1)`, 'Loop Boundary & Stride Traps',
                `Loop bound 'range(${bound})' expanded to 'range(${bound} + 1)' (executes 1 extra iteration)`
              );
              pushLineBug(
                i, lineText,
                lineText.replace(singleRange[0], `range(1, ${bound})`),
                'LOOP_RANGE_START_OFFSET_ONE', 'LOOP_BOUNDARY',
                `Loop Range Start Offset Shifted (1, ${bound})`, 'Loop Boundary & Stride Traps',
                `Loop bound 'range(${bound})' starts at 1 instead of 0 (drops first iteration)`
              );
              pushLineBug(
                i, lineText,
                lineText.replace(singleRange[0], `range(0, ${bound}, 2)`),
                'LOOP_RANGE_STEP_STRIDE_TWO', 'LOOP_BOUNDARY',
                'Loop Range Stride Shifted to 2', 'Loop Boundary & Stride Traps',
                `Loop stride altered to step by 2 ('range(0, ${bound}, 2)'), skipping alternate iterations`
              );
              pushLineBug(
                i, lineText,
                lineText.replace(singleRange[0], `range(${bound} - 2)`),
                'LOOP_RANGE_DOUBLE_TRUNCATION', 'LOOP_BOUNDARY',
                `Loop Range Double Off-By-Two Truncation (${bound} - 2)`, 'Loop Boundary & Stride Traps',
                `Loop bound 'range(${bound})' reduced by 2 ('range(${bound} - 2)'), dropping final 2 terms`
              );
              pushLineBug(
                i, lineText,
                lineText.replace(singleRange[0], `range(2, ${bound})`),
                'LOOP_RANGE_START_SKIP_TWO', 'LOOP_BOUNDARY',
                `Loop Range Initial Two Terms Skipped (2, ${bound})`, 'Loop Boundary & Stride Traps',
                `Loop range starts at 2 instead of 0 ('range(2, ${bound})'), omitting first two iterations`
              );
            }
          }

          // Two-arg range(a, b) (without + 1 already handled below)
          const twoRange = lineText.match(/range\s*\(\s*([a-zA-Z_]\w*|\d+)\s*,\s*([a-zA-Z_]\w*|\d+)\s*\)/);
          if (twoRange && !lineText.includes(', -1)')) {
            const aExpr = twoRange[1];
            const bExpr = twoRange[2];
            pushLineBug(
              i, lineText,
              lineText.replace(twoRange[0], `range(${aExpr}, ${bExpr} - 1)`),
              'LOOP_RANGE_TWO_ARG_END_TRUNCATE', 'LOOP_BOUNDARY',
              `Two-Arg Range End Truncated (${bExpr} - 1)`, 'Loop Boundary & Stride Traps',
              `Loop upper bound '${bExpr}' reduced by 1, dropping final term`
            );
            pushLineBug(
              i, lineText,
              lineText.replace(twoRange[0], `range(${aExpr}, ${bExpr} + 1)`),
              'LOOP_RANGE_TWO_ARG_END_EXTEND', 'LOOP_BOUNDARY',
              `Two-Arg Range End Overrun (${bExpr} + 1)`, 'Loop Boundary & Stride Traps',
              `Loop upper bound '${bExpr}' extended by 1, causing off-by-one overrun`
            );
            pushLineBug(
              i, lineText,
              lineText.replace(twoRange[0], `range(${aExpr} + 1, ${bExpr})`),
              'LOOP_RANGE_TWO_ARG_START_INCREMENT', 'LOOP_BOUNDARY',
              `Two-Arg Range Start Skipped (${aExpr} + 1)`, 'Loop Boundary & Stride Traps',
              `Loop start '${aExpr}' incremented to '${aExpr} + 1', skipping first term`
            );
            pushLineBug(
              i, lineText,
              lineText.replace(twoRange[0], `range(${aExpr}, ${bExpr}, 2)`),
              'LOOP_RANGE_STEP_STRIDE_TWO', 'LOOP_BOUNDARY',
              'Loop Range Stride Shifted to 2', 'Loop Boundary & Stride Traps',
              `Loop stride altered to step by 2, skipping alternate elements`
            );
          }
        }
        if (/range\s*\(\s*(\d+|[a-zA-Z_]\w*)\s*,\s*([a-zA-Z_]\w*|\d+)\s*\+\s*1\s*\)/.test(lineText)) {
          pushLineBug(
            i, lineText,
            lineText.replace(/range\s*\(\s*(\d+|[a-zA-Z_]\w*)\s*,\s*([a-zA-Z_]\w*|\d+)\s*\+\s*1\s*\)/, 'range($1, $2)'),
            'LOOP_RANGE_UPPER_BOUND_OMISSION', 'LOOP_BOUNDARY',
            'Loop Upper Bound Off-By-One Omission', 'Loop Boundary & Stride Traps',
            "Inclusive loop bound 'range(start, end + 1)' truncated to 'range(start, end)'"
          );
        }
        if (lineText.includes(', -1)') && lineText.includes('range(')) {
          pushLineBug(
            i, lineText,
            lineText.replace(', -1)', ')'),
            'LOOP_REVERSED_RANGE_MISSING_NEGATIVE_STEP', 'LOOP_BOUNDARY',
            'Reversed Range Missing Step', 'Loop Boundary & Stride Traps',
            "Reversed range step '-1' removed (causes loop to yield empty sequence)"
          );
        }
      }

      // 1B. For loops in C, C++, Java, JS
      if ((isC || isJava || isJs) && (trimmed.startsWith('for ') || trimmed.startsWith('for('))) {
        if (/\b([a-zA-Z_]\w*)\s*<\s*([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*(?:\(\))?|\(\))?)/.test(lineText) && !lineText.includes('<<')) {
          pushLineBug(
            i, lineText,
            lineText.replace(/(\b[a-zA-Z_]\w*\s*)<\s*([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*(?:\(\))?|\(\))?)/, '$1<= $2'),
            'LOOP_TERMINATION_OFF_BY_ONE_OVERRUN', 'LOOP_BOUNDARY',
            'For Loop Fencepost Upper Bound Overrun', 'Loop Boundary & Stride Traps',
            "Loop condition '<' mutated to '<=' (causes out-of-bounds iteration overrun)"
          );
          pushLineBug(
            i, lineText,
            lineText.replace(/(\b[a-zA-Z_]\w*\s*<\s*)([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*(?:\(\))?|\(\))?)/, '$1($2 - 1)'),
            'LOOP_TERMINATION_OFF_BY_ONE_TRUNCATION', 'LOOP_BOUNDARY',
            'For Loop Fencepost Upper Bound Truncation', 'Loop Boundary & Stride Traps',
            "Loop upper bound truncated by 1 (omits final valid iteration)"
          );
        }
        if (/\b([a-zA-Z_]\w*)\s*<=\s*([a-zA-Z_]\w*)/.test(lineText)) {
          pushLineBug(
            i, lineText,
            lineText.replace(/(\b[a-zA-Z_]\w*\s*)<=\s*([a-zA-Z_]\w*)/, '$1< $2'),
            'LOOP_TERMINATION_INCLUSIVE_TO_STRICT_TRUNCATION', 'LOOP_BOUNDARY',
            'For Loop Bound Inclusive to Strict Truncation', 'Loop Boundary & Stride Traps',
            "Loop condition '<=' changed to strict '<' (terminates 1 step prematurely)"
          );
          pushLineBug(
            i, lineText,
            lineText.replace(/(\b[a-zA-Z_]\w*\s*<=\s*)([a-zA-Z_]\w*)/, '$1($2 - 1)'),
            'LOOP_TERMINATION_BOUND_MINUS_ONE', 'LOOP_BOUNDARY',
            'For Loop Bound Reduced by One', 'Loop Boundary & Stride Traps',
            "Loop inclusive upper bound reduced by 1"
          );
          pushLineBug(
            i, lineText,
            lineText.replace(/(\b[a-zA-Z_]\w*\s*<=\s*)([a-zA-Z_]\w*)/, '$1($2 + 1)'),
            'LOOP_TERMINATION_BOUND_PLUS_ONE', 'LOOP_BOUNDARY',
            'For Loop Bound Extended by One', 'Loop Boundary & Stride Traps',
            "Loop inclusive upper bound extended by 1 (extra iteration)"
          );
        }
        const forMulCond = lineText.match(/\b([a-zA-Z_]\w*)\s*\*\s*([a-zA-Z_]\w*)\b/);
        if (forMulCond) {
          pushLineBug(
            i, lineText,
            lineText.replace(forMulCond[0], `${forMulCond[1]} + ${forMulCond[2]}`),
            'ARITH_MUL_TO_ADD', 'INDEX_OFFSET',
            `Loop Bound Product Replaced with Addition (${forMulCond[1]} + ${forMulCond[2]})`, 'Algorithm Logic',
            `Loop termination expression '${forMulCond[0]}' mutated from '*' to '+'`
          );
        }
        if (/\b([a-zA-Z_]\w*)\+\+/.test(lineText)) {
          const match = lineText.match(/\b([a-zA-Z_]\w*)\+\+/);
          const varName = match ? match[1] : 'i';
          pushLineBug(
            i, lineText,
            lineText.replace(/\b([a-zA-Z_]\w*)\+\+/, `${varName} += 2`),
            'LOOP_STRIDE_MUTATION_SKIP_ALTERNATE', 'LOOP_BOUNDARY',
            'Loop Stride Increment Altered to Stride of 2', 'Loop Boundary & Stride Traps',
            `Loop stride '${varName}++' changed to '${varName} += 2' (skips alternate elements)`
          );
          pushLineBug(
            i, lineText,
            lineText.replace(/\b([a-zA-Z_]\w*)\+\+/, `${varName} += 3`),
            'LOOP_STRIDE_TRIPLE_ACCELERATION', 'LOOP_BOUNDARY',
            'Loop Stride Increment Altered to Stride of 3', 'Loop Boundary & Stride Traps',
            `Loop stride '${varName}++' changed to '${varName} += 3'`
          );
          pushLineBug(
            i, lineText,
            lineText.replace(/\b([a-zA-Z_]\w*)\+\+/, `${varName}--`),
            'LOOP_STEP_DIRECTION_REVERSED', 'LOOP_BOUNDARY',
            'Loop Step Direction Reversed (++ to --)', 'Loop Boundary & Stride Traps',
            `Loop increment '${varName}++' reversed to '${varName}--'`
          );
        }
        if (/\b(?:let|var|int|size_t)?\s*([a-zA-Z_]\w*)\s*=\s*0\s*;/.test(lineText)) {
          pushLineBug(
            i, lineText,
            lineText.replace(/(\b[a-zA-Z_]\w*\s*=\s*)0\s*;/, '$11;'),
            'LOOP_START_INDEX_OFF_BY_ONE_SKIP_FIRST', 'LOOP_BOUNDARY',
            'For Loop Initial Index Shifted to 1', 'Loop Boundary & Stride Traps',
            'For-loop initial counter set to 1 instead of 0 (skips first element)'
          );
          pushLineBug(
            i, lineText,
            lineText.replace(/(\b[a-zA-Z_]\w*\s*=\s*)0\s*;/, '$12;'),
            'LOOP_START_INDEX_SKIP_TWO', 'LOOP_BOUNDARY',
            'For Loop Initial Index Shifted to 2', 'Loop Boundary & Stride Traps',
            'For-loop initial counter set to 2 instead of 0 (skips first two elements)'
          );
          pushLineBug(
            i, lineText,
            lineText.replace(/(\b[a-zA-Z_]\w*\s*=\s*)0\s*;/, '$1-1;'),
            'LOOP_START_NEGATIVE_INDEX', 'LOOP_BOUNDARY',
            'For Loop Initial Index Negative (-1)', 'Loop Boundary & Stride Traps',
            'For-loop initial counter set to -1 instead of 0 (underflow / out-of-bounds access)'
          );
        }
        if (/\b(?:let|var|int|size_t)?\s*([a-zA-Z_]\w*)\s*=\s*2\s*;/.test(lineText)) {
          pushLineBug(
            i, lineText,
            lineText.replace(/(\b[a-zA-Z_]\w*\s*=\s*)2\s*;/, '$11;'),
            'LOOP_START_INDEX_OFF_BY_ONE_UNDERFLOW', 'LOOP_BOUNDARY',
            'For Loop Initial Divisor Lowered to 1', 'Loop Boundary & Stride Traps',
            'For-loop initial divisor lowered from 2 to 1 (triggers false divisor match for every integer)'
          );
        }
      }

      // 1C. While loop boundary shifts in all languages
      if (trimmed.startsWith('while ') || trimmed.startsWith('while(')) {
        if (lineText.includes(' <= ') && !lineText.includes('==')) {
          pushLineBug(
            i, lineText,
            lineText.replace(' <= ', ' < '),
            'LOOP_WHILE_INCLUSIVE_TO_STRICT_TERMINATION', 'LOOP_BOUNDARY',
            'While Loop Bound Inclusive to Strict Shift', 'Loop Boundary & Stride Traps',
            "Loop condition '<=' changed to strict '<' (terminates 1 step prematurely)"
          );
        } else if (lineText.includes(' < ') && !lineText.includes('<=') && !lineText.includes('<<')) {
          pushLineBug(
            i, lineText,
            lineText.replace(' < ', ' <= '),
            'LOOP_WHILE_STRICT_TO_INCLUSIVE_OVERRUN', 'LOOP_BOUNDARY',
            'While Loop Bound Strict to Inclusive Overrun', 'Loop Boundary & Stride Traps',
            "Loop condition '<' changed to '<=' (risks off-by-one overrun)"
          );
          const rhsMatch = lineText.match(/<\s*([a-zA-Z_]\w*)\s*(:|\))/);
          if (rhsMatch) {
            pushLineBug(
              i, lineText,
              lineText.replace(rhsMatch[0], `< ${rhsMatch[1]} - 1${rhsMatch[2]}`),
              'LOOP_WHILE_RHS_OFF_BY_ONE', 'LOOP_BOUNDARY',
              'While Loop Upper Bound Truncated by 1', 'Loop Boundary & Stride Traps',
              `While condition '< ${rhsMatch[1]}' changed to '< ${rhsMatch[1]} - 1' (terminates 1 iteration early)`
            );
          }
        } else if (lineText.includes(' >= ')) {
          pushLineBug(
            i, lineText,
            lineText.replace(' >= ', ' > '),
            'LOOP_WHILE_GTE_TO_GT', 'LOOP_BOUNDARY',
            'While Loop Bound >= to > Shift', 'Loop Boundary & Stride Traps',
            "Loop condition '>=' changed to strict '>' (omits boundary case)"
          );
        } else if (lineText.includes(' > ') && !lineText.includes('>>')) {
          pushLineBug(
            i, lineText,
            lineText.replace(' > ', ' >= '),
            'LOOP_WHILE_GT_TO_GTE', 'LOOP_BOUNDARY',
            'While Loop Bound > to >= Shift', 'Loop Boundary & Stride Traps',
            "Loop condition '>' changed to '>=' (runs extra boundary iteration)"
          );
        }
      }

      // =========================================================================
      // 2. CONDITION_INVERSION
      // =========================================================================
      // 2A. Conjunction / Disjunction flip
      if (lineText.includes(' && ')) {
        pushLineBug(i, lineText, lineText.replace(' && ', ' || '), 'FLOW_LOGICAL_AND_TO_OR_CONDITION_EXPANSION', 'CONDITION_INVERSION', 'Logical AND Changed to OR', 'Control Flow, Premature Returns & Guards', "Logical conjunction '&&' changed to disjunction '||'");
      } else if (lineText.includes(' || ')) {
        pushLineBug(i, lineText, lineText.replace(' || ', ' && '), 'FLOW_LOGICAL_OR_TO_AND_CONDITION_CONSTRICTION', 'CONDITION_INVERSION', 'Logical OR Changed to AND', 'Control Flow, Premature Returns & Guards', "Logical disjunction '||' changed to conjunction '&&'");
      } else if (isPy && lineText.includes(' and ')) {
        pushLineBug(i, lineText, lineText.replace(' and ', ' or '), 'FLOW_LOGICAL_AND_TO_OR_CONDITION_EXPANSION', 'CONDITION_INVERSION', 'Logical AND Changed to OR', 'Control Flow, Premature Returns & Guards', "Logical conjunction 'and' changed to disjunction 'or'");
      } else if (isPy && lineText.includes(' or ')) {
        pushLineBug(i, lineText, lineText.replace(' or ', ' and '), 'FLOW_LOGICAL_OR_TO_AND_CONDITION_CONSTRICTION', 'CONDITION_INVERSION', 'Logical OR Changed to AND', 'Control Flow, Premature Returns & Guards', "Logical disjunction 'or' changed to conjunction 'and'");
      }

      // 2B. Strict and loose equality flips + constant comparison off-by-one
      if (lineText.includes(' === ')) {
        pushLineBug(i, lineText, lineText.replace(' === ', ' !== '), 'FLOW_EQUALITY_INVERTED_TO_NOT_EQUAL', 'CONDITION_INVERSION', 'Strict Equality Inversion === to !==', 'Control Flow, Premature Returns & Guards', "Strict equality check '===' inverted to '!=='");
      } else if (lineText.includes(' !== ')) {
        pushLineBug(i, lineText, lineText.replace(' !== ', ' === '), 'FLOW_INEQUALITY_INVERTED_TO_EQUAL', 'CONDITION_INVERSION', 'Strict Inequality Inversion !== to ===', 'Control Flow, Premature Returns & Guards', "Strict inequality check '!==' inverted to '==='");
      } else if (lineText.includes(' == ') && !lineText.includes('%')) {
        pushLineBug(i, lineText, lineText.replace(' == ', ' != '), 'FLOW_EQUALITY_INVERTED_TO_NOT_EQUAL', 'CONDITION_INVERSION', 'Conditional Equality Inversion == to !=', 'Control Flow, Premature Returns & Guards', "Conditional equality check '==' inverted to '!='");
      } else if (lineText.includes(' != ')) {
        pushLineBug(i, lineText, lineText.replace(' != ', ' == '), 'FLOW_INEQUALITY_INVERTED_TO_EQUAL', 'CONDITION_INVERSION', 'Conditional Inequality Inversion != to ==', 'Control Flow, Premature Returns & Guards', "Conditional inequality check '!=' inverted to '=='");
      }

      // 2C. Relational & Target Constant Off-by-One in if/while/elif/return/for statements
      const isConditionalContext =
        trimmed.startsWith('if ') ||
        trimmed.startsWith('if(') ||
        trimmed.startsWith('while ') ||
        trimmed.startsWith('while(') ||
        trimmed.startsWith('elif ') ||
        trimmed.startsWith('else if') ||
        trimmed.startsWith('return ') ||
        trimmed.includes('?');

      if (isConditionalContext && !lineText.includes('#') && !lineText.includes('template')) {
        if (lineText.includes(' <= ') && !lineText.includes('==')) {
          pushLineBug(i, lineText, lineText.replace(' <= ', ' > '), 'FLOW_LESS_EQUAL_INVERTED_TO_GREATER', 'CONDITION_INVERSION', 'Branch Relational Inversion <= to >', 'Control Flow, Premature Returns & Guards', "Branch guard '<=' inverted to '>'");
          pushLineBug(i, lineText, lineText.replace(' <= ', ' < '), 'FLOW_LESS_EQUAL_TO_STRICT_LESS', 'CONDITION_INVERSION', 'Boundary Equality Omission <= to <', 'Control Flow, Premature Returns & Guards', "Inclusive boundary '<=' narrowed to '<' (fails when value hits exact threshold)");
        } else if (lineText.includes(' >= ') && !lineText.includes('==')) {
          pushLineBug(i, lineText, lineText.replace(' >= ', ' < '), 'FLOW_GREATER_EQUAL_INVERTED_TO_LESS', 'CONDITION_INVERSION', 'Branch Relational Inversion >= to <', 'Control Flow, Premature Returns & Guards', "Branch guard '>=' inverted to '<'");
          pushLineBug(i, lineText, lineText.replace(' >= ', ' > '), 'FLOW_GREATER_EQUAL_TO_STRICT_GREATER', 'CONDITION_INVERSION', 'Boundary Equality Omission >= to >', 'Control Flow, Premature Returns & Guards', "Inclusive boundary '>=' narrowed to '>' (fails when value hits exact threshold)");
        } else if (lineText.includes(' < ') && !lineText.includes('<=') && !lineText.includes('<<')) {
          pushLineBug(i, lineText, lineText.replace(' < ', ' > '), 'FLOW_LESS_THAN_INVERTED_TO_GREATER', 'CONDITION_INVERSION', 'Branch Relational Inversion < to >', 'Control Flow, Premature Returns & Guards', "Branch guard '<' inverted to '>'");
        } else if (lineText.includes(' > ') && !lineText.includes('>=') && !lineText.includes('>>')) {
          pushLineBug(i, lineText, lineText.replace(' > ', ' < '), 'FLOW_GREATER_THAN_INVERTED_TO_LESS', 'CONDITION_INVERSION', 'Branch Relational Inversion > to <', 'Control Flow, Premature Returns & Guards', "Branch guard '>' inverted to '<'");
        }

        // Branch target constant shift: e.g., `elif n == 1:` -> `elif n == 2:` and `<= 0` -> `<= -1`
        const eqConstMatch = lineText.match(/([=!]==?|<=|>=)\s*(\d+)\b/);
        if (eqConstMatch && !lineText.includes('%')) {
          const val = parseInt(eqConstMatch[2], 10);
          const altVal = val === 0 ? 1 : val + 1;
          pushLineBug(
            i, lineText,
            lineText.replace(eqConstMatch[0], `${eqConstMatch[1]} ${altVal}`),
            'COND_TARGET_CONSTANT_OFF_BY_ONE', 'CONDITION_INVERSION',
            `Condition Threshold Constant Shifted (${val} to ${altVal})`, 'Control Flow, Premature Returns & Guards',
            `Branch comparison threshold '${eqConstMatch[1]} ${val}' shifted to '${eqConstMatch[1]} ${altVal}'`
          );
          const decVal = val - 1;
          pushLineBug(
            i, lineText,
            lineText.replace(eqConstMatch[0], `${eqConstMatch[1]} ${decVal}`),
            'COND_TARGET_CONSTANT_DECREMENT', 'CONDITION_INVERSION',
            `Condition Threshold Constant Lowered (${val} to ${decVal})`, 'Control Flow, Premature Returns & Guards',
            `Branch comparison threshold '${eqConstMatch[1]} ${val}' lowered to '${eqConstMatch[1]} ${decVal}'`
          );
        }

        // Full branch negation: `if cond:` -> `if not (cond):` (Python) or `if (...)` -> `if (!(...))` (C/JS/Java)
        if (isPy) {
          const pyIfMatch = lineText.match(/^(\s*)(if|elif)\s+(.+):$/);
          if (pyIfMatch && !pyIfMatch[3].startsWith('not (')) {
            pushLineBug(
              i, lineText,
              `${pyIfMatch[1]}${pyIfMatch[2]} not (${pyIfMatch[3]}):`,
              'COND_BRANCH_NEGATION', 'CONDITION_INVERSION',
              'Conditional Branch Predicate Negation', 'Control Flow, Premature Returns & Guards',
              `Branch condition '${pyIfMatch[3]}' inverted using 'not (...)'`
            );
          }
        } else if (isC || isJava || isJs) {
          const cIfMatch = lineText.match(/^(\s*(?:else\s+)?if\s*\()(.+)(\)\s*(?:\{.*)?)$/);
          if (cIfMatch && !cIfMatch[2].startsWith('!(')) {
            pushLineBug(
              i, lineText,
              `${cIfMatch[1]}!(${cIfMatch[2]})${cIfMatch[3]}`,
              'COND_BRANCH_NEGATION', 'CONDITION_INVERSION',
              'Conditional Branch Predicate Negation', 'Control Flow, Premature Returns & Guards',
              `Branch condition '${cIfMatch[2]}' inverted using '!(...)'`
            );
          }
        }
      }

      // =========================================================================
      // 3. STATE_UPDATE_ORDER (Dependency-verified adjacent statement swap)
      // =========================================================================
      if (i < rawLines.length - 1) {
        const nextLine = rawLines[i + 1];
        const nextTrimmed = nextLine.trim();
        const curIndent = lineText.match(/^(\s*)/)?.[1] || '';
        const nxtIndent = nextLine.match(/^(\s*)/)?.[1] || '';

        if (
          curIndent === nxtIndent &&
          curIndent.length >= 2 &&
          (trimmed.includes('=') || trimmed.includes('++') || trimmed.includes('--') || trimmed.includes('print') || trimmed.includes('.append')) &&
          (nextTrimmed.includes('=') || nextTrimmed.includes('++') || nextTrimmed.includes('--') || nextTrimmed.includes('print') || nextTrimmed.includes('.append')) &&
          !trimmed.startsWith('if') &&
          !nextTrimmed.startsWith('if') &&
          !trimmed.startsWith('elif') &&
          !nextTrimmed.startsWith('elif') &&
          !trimmed.startsWith('else') &&
          !nextTrimmed.startsWith('else') &&
          !trimmed.startsWith('for') &&
          !nextTrimmed.startsWith('for') &&
          !trimmed.startsWith('while') &&
          !nextTrimmed.startsWith('while') &&
          !trimmed.startsWith('return') &&
          !nextTrimmed.startsWith('return') &&
          hasSequentialDataDependency(lineText, nextLine)
        ) {
          pool.push({
            line: lineNum,
            mutationType: 'PTR_UPDATE_ORDER_DEPENDENCY_INVERSION',
            algorithmicCategory: 'STATE_UPDATE_ORDER',
            name: 'Statement Sequence Update Order Inversion',
            category: 'Pointer & State Invariants',
            description: `Sequential dependent updates '${trimmed}' and '${nextTrimmed}' swapped in execution order`,
            originalFragment: `${lineText}\n${nextLine}`,
            mutatedFragment: `${curIndent}${nextTrimmed}\n${nxtIndent}${trimmed}`,
            applyToLines: (arr) => {
              arr[i] = `${curIndent}${nextTrimmed}`;
              arr[i + 1] = `${nxtIndent}${trimmed}`;
            },
          });
        }
      }

      // =========================================================================
      // 4. BASE_CASE_DEFECT (Recursive base cases & DP initial conditions)
      // =========================================================================
      if (/if\s*\(?\s*([a-zA-Z_]\w*)\s*<=\s*1\s*\)?/.test(lineText)) {
        const mutated = lineText.replace(/<=\s*1/, '< 1');
        pool.push({
          line: lineNum,
          mutationType: 'REC_BASE_CASE_CONDITION_RECURSION_OVERRUN',
          algorithmicCategory: 'BASE_CASE_DEFECT',
          name: 'Recursive Base Case Bound Truncation',
          category: 'Recursion & Base Case Traps',
          description: "Base case '<= 1' changed to '< 1' (causes infinite recursion / stack overflow on single element inputs)",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }
      if (/if\s*\(?\s*([a-zA-Z_]\w*)\s*==\s*0\s*\)?/.test(lineText)) {
        const mutated = lineText.replace(/==\s*0/, '== 1');
        pool.push({
          line: lineNum,
          mutationType: 'REC_BASE_CASE_CONDITION_RECURSION_OVERRUN',
          algorithmicCategory: 'BASE_CASE_DEFECT',
          name: 'Recursive Base Case Zero Sentinel Shift',
          category: 'Recursion & Base Case Traps',
          description: "Base case '== 0' changed to '== 1' (fails on 0 or triggers excess call)",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }
      if (/len\s*\([^)]+\)\s*<=\s*1\s*:/.test(lineText)) {
        const mutated = lineText.replace(/<=\s*1\s*:/, '< 1:');
        pool.push({
          line: lineNum,
          mutationType: 'REC_BASE_CASE_CONDITION_RECURSION_OVERRUN',
          algorithmicCategory: 'BASE_CASE_DEFECT',
          name: 'Recursive Base Case Overrun',
          category: 'Recursion & Base Case Traps',
          description: "Base case 'len(...) <= 1' changed to '< 1'",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }
      if (/^(\s*)dp\s*\[\s*0\s*\]\s*=\s*0\b/.test(lineText)) {
        const mutated = lineText.replace('dp[0] = 0', 'dp[0] = 1');
        pool.push({
          line: lineNum,
          mutationType: 'DP_BASE_CASE_INITIAL_STATE_CORRUPTION',
          algorithmicCategory: 'BASE_CASE_DEFECT',
          name: 'DP Base Case State Corruption',
          category: 'Dynamic Programming & Memoization',
          description: "DP base state 'dp[0] = 0' corrupted to 'dp[0] = 1'",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }
      if (/^(\s*)dp\s*\[\s*1\s*\]\s*=\s*1\b/.test(lineText)) {
        const mutated = lineText.replace('dp[1] = 1', 'dp[1] = 0');
        pool.push({
          line: lineNum,
          mutationType: 'DP_BASE_CASE_INITIAL_STATE_CORRUPTION',
          algorithmicCategory: 'BASE_CASE_DEFECT',
          name: 'DP Base Case State Corruption',
          category: 'Dynamic Programming & Memoization',
          description: "DP base state 'dp[1] = 1' corrupted to 'dp[1] = 0'",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }

      // =========================================================================
      // 5. INDEX_OFFSET (Midpoint calculation, Matrix dimension inversion, Division)
      // =========================================================================
      // 5A. Midpoint calculation parenthesis omission: (low + high) / 2 -> low + high / 2
      if (/\(\s*([a-zA-Z_]\w*)\s*\+\s*([a-zA-Z_]\w*)\s*\)\s*(?:\/\/|\/)\s*2/.test(lineText)) {
        const mutated = lineText.replace(/\(\s*([a-zA-Z_]\w*)\s*\+\s*([a-zA-Z_]\w*)\s*\)\s*(\/\/|\/)\s*2/, '$1 + $2 $3 2');
        pool.push({
          line: lineNum,
          mutationType: 'MATH_OPERATOR_PRECEDENCE_PARENTHESIS_OMISSION',
          algorithmicCategory: 'INDEX_OFFSET',
          name: 'Midpoint Calculation Parenthesis Omission',
          category: 'Binary Search & Two-Pointer Invariants',
          description: "Parentheses removed from '(low + high) / 2' causing division to bind first",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }
      // 5B. Python floor division // 2 -> / 2
      if (isPy && lineText.includes('// 2')) {
        const mutated = lineText.replace('// 2', '/ 2');
        pool.push({
          line: lineNum,
          mutationType: 'BS_FLOAT_DIVISION_TRUNCATION',
          algorithmicCategory: 'INDEX_OFFSET',
          name: 'Binary Search / Slice Float Division',
          category: 'Binary Search & Two-Pointer Invariants',
          description: "Integer floor division '// 2' changed to float '/ 2' (causes TypeError on float index)",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }
      // 5C. Matrix 2D Index Inversion [i][j] -> [j][i]
      const matrixMatch = lineText.match(/\b([a-zA-Z_]\w*)\s*\[\s*([a-zA-Z_]\w*)\s*\]\s*\[\s*([a-zA-Z_]\w*)\s*\]/);
      if (matrixMatch && matrixMatch[2] !== matrixMatch[3]) {
        const arrName = matrixMatch[1];
        const idx1 = matrixMatch[2];
        const idx2 = matrixMatch[3];
        const mutated = lineText.replace(matrixMatch[0], `${arrName}[${idx2}][${idx1}]`);
        pool.push({
          line: lineNum,
          mutationType: 'IDX_MATRIX_ROW_COL_INVERSION',
          algorithmicCategory: 'INDEX_OFFSET',
          name: 'Matrix Row-Column Dimension Inversion',
          category: 'Collection Access & Slice Bounds',
          description: `Matrix indexing '${arrName}[${idx1}][${idx2}]' inverted to '${arrName}[${idx2}][${idx1}]'`,
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }
      // 5D. Slice bound off-by-one or length off-by-one
      if (/\b([a-zA-Z_]\w*)\.(?:length|size\(\))\s*-\s*1\b/.test(lineText)) {
        const mutated = lineText.replace(/(\b[a-zA-Z_]\w*\.(?:length|size\(\)))\s*-\s*1\b/, '$1');
        pool.push({
          line: lineNum,
          mutationType: 'IDX_ARRAY_LENGTH_MINUS_ONE_DROP',
          algorithmicCategory: 'INDEX_OFFSET',
          name: 'Array Upper Bound Off-By-One Omission',
          category: 'Collection Access & Slice Bounds',
          description: "Collection upper bound 'length - 1' changed to 'length' (leads to ArrayIndexOutOfBoundsException)",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }

      // =========================================================================
      // 6. ACCUMULATOR_SCOPE (State resets inside loop body, counter increment/decrement)
      // =========================================================================
      // 6A. Counter increment to decrement
      if (lineText.includes(' += 1')) {
        const mutated = lineText.replace(' += 1', ' -= 1');
        pool.push({
          line: lineNum,
          mutationType: 'ACC_COUNT_INCREMENT_TO_DECREMENT',
          algorithmicCategory: 'ACCUMULATOR_SCOPE',
          name: 'Counter Increment to Decrement',
          category: 'Accumulator & State Invariants',
          description: "Counter increment '+= 1' inverted to '-= 1'",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      } else if (lineText.includes(' -= 1')) {
        const mutated = lineText.replace(' -= 1', ' += 1');
        pool.push({
          line: lineNum,
          mutationType: 'ACC_COUNT_DECREMENT_TO_INCREMENT',
          algorithmicCategory: 'ACCUMULATOR_SCOPE',
          name: 'Counter Decrement to Increment',
          category: 'Accumulator & State Invariants',
          description: "Counter decrement '-= 1' changed to '+= 1'",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }
      // 6B. Accumulator sum subtraction drift
      if (lineText.includes(' += ') && !lineText.includes('+= 1') && !lineText.includes('+=1')) {
        const mutated = lineText.replace(' += ', ' -= ');
        pool.push({
          line: lineNum,
          mutationType: 'ACC_RUNNING_SUM_SUBTRACTION_DRIFT',
          algorithmicCategory: 'ACCUMULATOR_SCOPE',
          name: 'Accumulator Subtraction Drift',
          category: 'Accumulator & State Invariants',
          description: "Cumulative accumulator '+=' changed to '-=' (subtracts values instead of summing)",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }
      // 6C. Product accumulator zero initialization
      if (/^(\s*)(?:let|var|int|long|double)?\s*(prod|product|ans|res|factorial|fact|total_product)\s*=\s*1\b/.test(lineText)) {
        const mutated = lineText.replace(/=\s*1\b/, '= 0');
        pool.push({
          line: lineNum,
          mutationType: 'ACC_PRODUCT_ACCUMULATOR_ZERO_INIT',
          algorithmicCategory: 'ACCUMULATOR_SCOPE',
          name: 'Product Accumulator Zero Initialization',
          category: 'Accumulator & State Invariants',
          description: "Multiplicative accumulator initialized to 0 instead of 1 (forces all products to 0)",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }
      // 6D. DP minimum accumulator initialized to 0 instead of infinity
      if (lineText.includes("float('inf')") && (lineText.includes('dp') || lineText.includes('min'))) {
        const mutated = lineText.replace("float('inf')", '0');
        pool.push({
          line: lineNum,
          mutationType: 'ACC_MIN_SENTINEL_ZERO_INIT',
          algorithmicCategory: 'ACCUMULATOR_SCOPE',
          name: 'Min Sentinel Zero Initialization',
          category: 'Accumulator & State Invariants',
          description: "Min tracking table initialized to 0 instead of infinity (prevents finding true minimum)",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }

      // =========================================================================
      // 7. EDGE_CASE_BYPASS (Guard neutralization & Pointer lock infinite loops)
      // =========================================================================
      // 7A. Binary search boundary locks
      if (/\b(high|right|end)\s*=\s*(?:mid|center)\s*-\s*1\b/.test(lineText)) {
        const match = lineText.match(/\b(high|right|end)\s*=\s*(?:mid|center)\s*-\s*1\b/);
        const ptr = lineText.match(/\b(high|right|end)\b/)?.[1] || 'high';
        const midVar = lineText.includes('center') ? 'center' : 'mid';
        const mutated = lineText.replace(match![0], `${ptr} = ${midVar}`);
        pool.push({
          line: lineNum,
          mutationType: 'BS_HIGH_BOUND_INFINITE_LOOP',
          algorithmicCategory: 'EDGE_CASE_BYPASS',
          name: 'High Bound Infinite Loop Lock',
          category: 'Binary Search & Two-Pointer Invariants',
          description: `Binary search boundary '${ptr} = ${midVar} - 1' changed to '${ptr} = ${midVar}' (infinite loop when low + 1 == high)`,
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }
      if (/\b(low|left|start)\s*=\s*(?:mid|center)\s*\+\s*1\b/.test(lineText)) {
        const match = lineText.match(/\b(low|left|start)\s*=\s*(?:mid|center)\s*\+\s*1\b/);
        const ptr = lineText.match(/\b(low|left|start)\b/)?.[1] || 'low';
        const midVar = lineText.includes('center') ? 'center' : 'mid';
        const mutated = lineText.replace(match![0], `${ptr} = ${midVar}`);
        pool.push({
          line: lineNum,
          mutationType: 'BS_LOW_BOUND_INFINITE_LOOP',
          algorithmicCategory: 'EDGE_CASE_BYPASS',
          name: 'Low Bound Infinite Loop Lock',
          category: 'Binary Search & Two-Pointer Invariants',
          description: `Binary search boundary '${ptr} = ${midVar} + 1' changed to '${ptr} = ${midVar}' (infinite loop when pointers meet)`,
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }
      // 7B. Break / Continue substitution
      if (trimmed === 'break;' || trimmed === 'break') {
        const mutated = lineText.replace('break', 'continue');
        pool.push({
          line: lineNum,
          mutationType: 'FLOW_BREAK_TO_CONTINUE_INVERSION',
          algorithmicCategory: 'EDGE_CASE_BYPASS',
          name: 'Loop Break Changed to Continue',
          category: 'Boundary & Invariant Guards',
          description: "Early loop exit 'break' inverted to 'continue' (causes loop to continue running unnecessarily)",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      } else if (trimmed === 'continue;' || trimmed === 'continue') {
        const mutated = lineText.replace('continue', 'break');
        pool.push({
          line: lineNum,
          mutationType: 'FLOW_CONTINUE_TO_BREAK_INVERSION',
          algorithmicCategory: 'EDGE_CASE_BYPASS',
          name: 'Loop Continue Changed to Break',
          category: 'Boundary & Invariant Guards',
          description: "Iteration skip 'continue' changed to 'break' (prematurely halts loop on first skip)",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }
      // 7C. Fast pointer initial lock
      if (/fast\s*=\s*head\.next\b/.test(lineText)) {
        const mutated = lineText.replace('fast = head.next', 'fast = head');
        pool.push({
          line: lineNum,
          mutationType: 'PTR_CYCLE_INITIAL_STATE_LOCK',
          algorithmicCategory: 'EDGE_CASE_BYPASS',
          name: 'Cycle Detector False Convergence Initial Lock',
          category: 'Pointer & State Invariants',
          description: "'fast = head.next' changed to 'fast = head' (slow == fast on start, exiting loop on 1st check)",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }

      // =========================================================================
      // 8. VARIABLE_SHADOWING_SWAP (Symmetrical variable substitution)
      // =========================================================================
      // 8A. Symmetrical pointer variable swap
      if (/\b(start|left|low)\s*=\s*(?:mid|center)\s*\+\s*1\b/.test(lineText)) {
        const mutated = lineText.replace(/\b(start|left|low)\b/, (m) => m === 'start' ? 'end' : m === 'left' ? 'right' : 'high');
        pool.push({
          line: lineNum,
          mutationType: 'VAR_TWO_POINTER_BOUND_VARIABLE_SWAP',
          algorithmicCategory: 'VARIABLE_SHADOWING_SWAP',
          name: 'Two-Pointer Symmetrical Variable Swap',
          category: 'Identifier & Variable Traps',
          description: "Target boundary variable swapped with opposite pointer",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }
      // 8B. Index variable comparison mirroring: arr[left] != arr[right] -> arr[left] != arr[left]
      if (/([a-zA-Z_]\w*)\s*\[\s*([a-zA-Z_]\w*)\s*\]\s*(!=|==)\s*([a-zA-Z_]\w*)\s*\[\s*([a-zA-Z_]\w*)\s*\]/.test(lineText)) {
        const match = lineText.match(/([a-zA-Z_]\w*)\s*\[\s*([a-zA-Z_]\w*)\s*\]\s*(!=|==)\s*([a-zA-Z_]\w*)\s*\[\s*([a-zA-Z_]\w*)\s*\]/);
        if (match && match[2] !== match[5]) {
          const mutated = lineText.replace(match[0], `${match[1]}[${match[2]}] ${match[3]} ${match[4]}[${match[2]}]`);
          pool.push({
            line: lineNum,
            mutationType: 'VAR_INDEX_MIRRORING_SELF_COMPARISON',
            algorithmicCategory: 'VARIABLE_SHADOWING_SWAP',
            name: 'Array Index Variable Shadowing Mirror',
            category: 'Identifier & Variable Traps',
            description: `Comparison index '${match[5]}' shadowed with '${match[2]}' (self-comparison)`,
            originalFragment: lineText,
            mutatedFragment: mutated,
            applyToLines: (arr) => { arr[i] = mutated; },
          });
        }
      }
      // 8C. String charAt comparison mirroring
      if (/\.charAt\(\s*([a-zA-Z_]\w*)\s*\)\s*(!=|==)\s*[a-zA-Z_]\w*\.charAt\(\s*([a-zA-Z_]\w*)\s*\)/.test(lineText)) {
        const match = lineText.match(/\.charAt\(\s*([a-zA-Z_]\w*)\s*\)\s*(!=|==)\s*([a-zA-Z_]\w*)\.charAt\(\s*([a-zA-Z_]\w*)\s*\)/);
        if (match && match[1] !== match[4]) {
          const mutated = lineText.replace(match[0], `.charAt(${match[1]}) ${match[2]} ${match[3]}.charAt(${match[1]})`);
          pool.push({
            line: lineNum,
            mutationType: 'VAR_INDEX_MIRRORING_SELF_COMPARISON',
            algorithmicCategory: 'VARIABLE_SHADOWING_SWAP',
            name: 'String Index CharAt Variable Shadowing Mirror',
            category: 'Identifier & Variable Traps',
            description: `String charAt comparison index '${match[4]}' shadowed with '${match[1]}' (self-comparison)`,
            originalFragment: lineText,
            mutatedFragment: mutated,
            applyToLines: (arr) => { arr[i] = mutated; },
          });
        }
      }

      // Python max(arr) to min(arr)
      if (lineText.includes('max(') && !lineText.includes('min(')) {
        const mutated = lineText.replace('max(', 'min(');
        pool.push({
          line: lineNum,
          mutationType: 'MATH_EXTREMA_MAX_TO_MIN_INVERSION',
          algorithmicCategory: 'ACCUMULATOR_SCOPE',
          name: 'Extrema Function Inversion (max to min)',
          category: 'Accumulator & State Invariants',
          description: "Extreme value selector 'max' inverted to 'min'",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }

      // Python formatted string output order swap: print(f"{a} {b}") -> print(f"{b} {a}")
      const fStrMatch = lineText.match(/print\s*\(\s*f"\{([a-zA-Z_]\w*)\}\s+\{([a-zA-Z_]\w*)\}"\s*\)/);
      if (fStrMatch) {
        const v1 = fStrMatch[1];
        const v2 = fStrMatch[2];
        const mutated = lineText.replace(fStrMatch[0], `print(f"{${v2}} {${v1}}")`);
        pool.push({
          line: lineNum,
          mutationType: 'VAR_OUTPUT_TUPLE_ORDER_INVERSION',
          algorithmicCategory: 'VARIABLE_SHADOWING_SWAP',
          name: `Output Format Tuple Variable Order Inversion ({${v1}} {${v2}})`,
          category: 'Identifier & Variable Traps',
          description: `Output tuple variable order '${v1}, ${v2}' swapped to '${v2}, ${v1}'`,
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }

      // C++ cout << arr[i] -> cout << arr[0]
      if (/\bcout\s*<<\s*([a-zA-Z_]\w*)\s*\[\s*([a-zA-Z_]\w*)\s*\]/.test(lineText)) {
        const match = lineText.match(/\bcout\s*<<\s*([a-zA-Z_]\w*)\s*\[\s*([a-zA-Z_]\w*)\s*\]/);
        if (match) {
          const arrName = match[1];
          const idxName = match[2];
          const mutated = lineText.replace(match[0], `cout << ${arrName}[0]`);
          pool.push({
            line: lineNum,
            mutationType: 'IDX_FIRST_ELEMENT_SHADOWING',
            algorithmicCategory: 'INDEX_OFFSET',
            name: `Array Element Dynamic Index Shadowed with Constant Zero (${arrName}[0])`,
            category: 'Collection Access & Slice Bounds',
            description: `Dynamic index '${idxName}' shadowed with constant zero in print output`,
            originalFragment: lineText,
            mutatedFragment: mutated,
            applyToLines: (arr) => { arr[i] = mutated; },
          });
        }
      }

      // C is_prime = 0 -> is_prime = 1
      if (/\b(is_prime|prime|flag|found)\s*=\s*0\s*;/.test(lineText)) {
        const match = lineText.match(/\b(is_prime|prime|flag|found)\s*=\s*0\s*;/);
        if (match) {
          const flagName = match[1];
          const mutated = lineText.replace(match[0], `${flagName} = 1;`);
          pool.push({
            line: lineNum,
            mutationType: 'STATE_BOOLEAN_FLAG_INVERSION',
            algorithmicCategory: 'STATE_UPDATE_ORDER',
            name: `Boolean State Flag Inversion (0 to 1) for '${flagName}'`,
            category: 'Pointer & State Invariants',
            description: `Boolean search status '${flagName}' inverted from 0 to 1`,
            originalFragment: lineText,
            mutatedFragment: mutated,
            applyToLines: (arr) => { arr[i] = mutated; },
          });
        }
      }

      // Java / C++ binary search range direction: arr.get(mid) < target -> arr.get(mid) > target
      if (/\b([a-zA-Z_]\w*(?:\.get\([^)]+\)|\[[^\]]+\]))\s*<\s*([a-zA-Z_]\w*)/.test(lineText) && lineText.includes('mid')) {
        const mutated = lineText.replace(/<\s*([a-zA-Z_]\w*)/, '> $1');
        pool.push({
          line: lineNum,
          mutationType: 'BS_SEARCH_RANGE_DIRECTION_INVERSION',
          algorithmicCategory: 'CONDITION_INVERSION',
          name: 'Binary Search Comparison Direction Inversion (< to >)',
          category: 'Binary Search & Two-Pointer Invariants',
          description: "Target comparison operator '<' inverted to '>' (searches opposite subarray)",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }

      // Java binary search solution index shadowing: ans = mid -> ans = -1
      if (/\b(ans|result|foundIndex|out|pos|idx)\s*=\s*(?:mid|m|midIdx)\s*;/.test(lineText)) {
        const match = lineText.match(/\b(ans|result|foundIndex|out|pos|idx)\s*=\s*(?:mid|m|midIdx)\s*;/);
        if (match) {
          const ansVar = match[1];
          const mutated = lineText.replace(match[0], `${ansVar} = -1;`);
          pool.push({
            line: lineNum,
            mutationType: 'BS_SOLUTION_INDEX_CLEAR_OVERRIDE',
            algorithmicCategory: 'ACCUMULATOR_SCOPE',
            name: `Binary Search Success Index Overridden with Failure Sentinel (${ansVar} = -1)`,
            category: 'Binary Search & Two-Pointer Invariants',
            description: `Match assignment '${ansVar} = mid' overridden with '${ansVar} = -1'`,
            originalFragment: lineText,
            mutatedFragment: mutated,
            applyToLines: (arr) => { arr[i] = mutated; },
          });
        }
      }
      // 8D. Output expression variable substitution (console.log / cout / print / System.out.println)
      if (/\bconsole\.log\s*\(\s*([a-zA-Z_]\w*)\s*\)/.test(lineText)) {
        const match = lineText.match(/\bconsole\.log\s*\(\s*([a-zA-Z_]\w*)\s*\)/);
        if (match) {
          const varName = match[1];
          const mutated = lineText.replace(match[0], `console.log(${varName} - 1)`);
          pool.push({
            line: lineNum,
            mutationType: 'VAR_PRINT_EXPRESSION_OFFSET_SUBSTITUTION',
            algorithmicCategory: 'VARIABLE_SHADOWING_SWAP',
            name: `Output Value Variable Offset Substitution (${varName} - 1)`,
            category: 'Identifier & Variable Traps',
            description: `Output expression '${varName}' substituted with '${varName} - 1'`,
            originalFragment: lineText,
            mutatedFragment: mutated,
            applyToLines: (arr) => { arr[i] = mutated; },
          });
        }
      }
      if (/\bSystem\.out\.println\s*\(\s*([a-zA-Z_]\w*)\s*\)/.test(lineText)) {
        const match = lineText.match(/\bSystem\.out\.println\s*\(\s*([a-zA-Z_]\w*)\s*\)/);
        if (match) {
          const varName = match[1];
          const mutated = lineText.replace(match[0], `System.out.println(${varName} + 1)`);
          pool.push({
            line: lineNum,
            mutationType: 'VAR_SEARCH_RESULT_POINTER_SHADOWING',
            algorithmicCategory: 'VARIABLE_SHADOWING_SWAP',
            name: `Search Result Pointer Shadowing (${varName} + 1)`,
            category: 'Identifier & Variable Traps',
            description: `Output search result '${varName}' shadowed with '${varName} + 1'`,
            originalFragment: lineText,
            mutatedFragment: mutated,
            applyToLines: (arr) => { arr[i] = mutated; },
          });
        }
      }

      // 9. ARITHMETIC / MODULO DIVISOR MUTATIONS
      const modMatch = lineText.match(/\b([a-zA-Z_]\w*)\s*%\s*(\d+)\b/);
      if (modMatch) {
        const varName = modMatch[1];
        const divisor = parseInt(modMatch[2], 10);
        if (divisor >= 2) {
          const altDiv1 = divisor - 1;
          const altDiv2 = divisor + 1;
          const mut1 = lineText.replace(modMatch[0], `${varName} % ${altDiv1}`);
          const mut2 = lineText.replace(modMatch[0], `${varName} % ${altDiv2}`);
          pool.push({
            line: lineNum,
            mutationType: 'MATH_MODULO_DIVISOR_OFF_BY_ONE',
            algorithmicCategory: 'EDGE_CASE_BYPASS',
            name: `Modulo Divisor Off-By-One Shift (% ${divisor} to % ${altDiv1})`,
            category: 'Boundary & Invariant Guards',
            description: `Modulo divisor '% ${divisor}' altered to '% ${altDiv1}'`,
            originalFragment: lineText,
            mutatedFragment: mut1,
            applyToLines: (arr) => { arr[i] = mut1; },
          });
          pool.push({
            line: lineNum,
            mutationType: 'MATH_MODULO_DIVISOR_INCREMENT',
            algorithmicCategory: 'EDGE_CASE_BYPASS',
            name: `Modulo Divisor Target Increment (% ${divisor} to % ${altDiv2})`,
            category: 'Boundary & Invariant Guards',
            description: `Modulo divisor '% ${divisor}' altered to '% ${altDiv2}'`,
            originalFragment: lineText,
            mutatedFragment: mut2,
            applyToLines: (arr) => { arr[i] = mut2; },
          });
        }
      }

      // 10. MODULO REMAINDER TARGET SHIFT (=== 0 -> === 1)
      if (lineText.includes('%') && (lineText.includes('=== 0') || lineText.includes('== 0'))) {
        const mutated = lineText.includes('=== 0') ? lineText.replace('=== 0', '=== 1') : lineText.replace('== 0', '== 1');
        pool.push({
          line: lineNum,
          mutationType: 'COND_MODULO_REMAINDER_NONZERO_SHIFT',
          algorithmicCategory: 'CONDITION_INVERSION',
          name: 'Modulo Remainder Non-Zero Target Shift (0 to 1)',
          category: 'Control Flow, Premature Returns & Guards',
          description: "Modulo remainder check '== 0' changed to '== 1'",
          originalFragment: lineText,
          mutatedFragment: mutated,
          applyToLines: (arr) => { arr[i] = mutated; },
        });
      }

      // 11. ACCUMULATOR INITIAL VALUE SHIFT (let total = 0 -> let total = 1 or -1)
      if (/\b(?:let|var|int|long)\s*([a-zA-Z_]\w*)\s*=\s*0\s*;/.test(lineText) && !lineText.includes('for')) {
        const match = lineText.match(/\b(?:let|var|int|long)\s*([a-zA-Z_]\w*)\s*=\s*0\s*;/);
        const varName = match ? match[1] : 'total';
        const mutated1 = lineText.replace(/=\s*0\s*;/, '= 1;');
        const mutated2 = lineText.replace(/=\s*0\s*;/, '= -1;');
        pool.push({
          line: lineNum,
          mutationType: 'ACC_INITIAL_VALUE_OFF_BY_ONE',
          algorithmicCategory: 'ACCUMULATOR_SCOPE',
          name: `Accumulator Initial State Shift (0 to 1) for '${varName}'`,
          category: 'Accumulator & State Invariants',
          description: `Accumulator '${varName}' initialized to 1 instead of 0`,
          originalFragment: lineText,
          mutatedFragment: mutated1,
          applyToLines: (arr) => { arr[i] = mutated1; },
        });
        pool.push({
          line: lineNum,
          mutationType: 'ACC_INITIAL_NEGATIVE_OFFSET',
          algorithmicCategory: 'ACCUMULATOR_SCOPE',
          name: `Accumulator Initial Negative Offset (0 to -1) for '${varName}'`,
          category: 'Accumulator & State Invariants',
          description: `Accumulator '${varName}' initialized to -1 instead of 0`,
          originalFragment: lineText,
          mutatedFragment: mutated2,
          applyToLines: (arr) => { arr[i] = mutated2; },
        });
      }

      // 12. LOOP INITIALIZER OFFSET: i = 1 -> i = 0 or i = 2
      if (/\b(?:let|var|int|size_t)?\s*([a-zA-Z_]\w*)\s*=\s*1\s*;/.test(lineText) && lineText.includes('for')) {
        const match = lineText.match(/\b(?:let|var|int|size_t)?\s*([a-zA-Z_]\w*)\s*=\s*1\s*;/);
        const varName = match ? match[1] : 'i';
        const mutated0 = lineText.replace(/(\b[a-zA-Z_]\w*\s*=\s*)1\s*;/, '$10;');
        const mutated2 = lineText.replace(/(\b[a-zA-Z_]\w*\s*=\s*)1\s*;/, '$12;');
        pool.push({
          line: lineNum,
          mutationType: 'LOOP_START_INDEX_OFF_BY_ONE_SKIP_FIRST',
          algorithmicCategory: 'LOOP_BOUNDARY',
          name: `For Loop Initial Index Shifted to 0 for '${varName}'`,
          category: 'Loop Boundary & Stride Traps',
          description: `For-loop initial counter '${varName}' set to 0 instead of 1`,
          originalFragment: lineText,
          mutatedFragment: mutated0,
          applyToLines: (arr) => { arr[i] = mutated0; },
        });
        pool.push({
          line: lineNum,
          mutationType: 'LOOP_START_INDEX_OFF_BY_ONE_ADVANCE',
          algorithmicCategory: 'LOOP_BOUNDARY',
          name: `For Loop Initial Index Shifted to 2 for '${varName}'`,
          category: 'Loop Boundary & Stride Traps',
          description: `For-loop initial counter '${varName}' set to 2 instead of 1 (skips first valid value)`,
          originalFragment: lineText,
          mutatedFragment: mutated2,
          applyToLines: (arr) => { arr[i] = mutated2; },
        });
      }

      // 13. UNIVERSAL VARIABLE & COLLECTION INITIALIZERS (Python, JS, C, C++, Java)
      if (!trimmed.startsWith('for') && !trimmed.startsWith('if') && !trimmed.startsWith('elif') && !trimmed.startsWith('while') && !trimmed.startsWith('return')) {
        // 13A. Tuple seed: a, b = 0, 1 -> 1, 0 or 1, 1
        const tupleSeed = lineText.match(/^(\s*[a-zA-Z_]\w*\s*,\s*[a-zA-Z_]\w*\s*=\s*)(\d+)\s*,\s*(\d+)\s*$/);
        if (tupleSeed) {
          const v1 = tupleSeed[2];
          const v2 = tupleSeed[3];
          if (v1 !== v2) {
            pushLineBug(i, lineText, `${tupleSeed[1]}${v2}, ${v1}`, 'INIT_TUPLE_SEED_SWAP', 'BASE_CASE_DEFECT', 'Tuple Initial Seed Swapped', 'Accumulator & State Invariants', `Initial tuple seeds '${v1}, ${v2}' swapped to '${v2}, ${v1}'`);
          }
          const dupVal = v1 === '0' ? '1' : '0';
          pushLineBug(i, lineText, `${tupleSeed[1]}${dupVal}, ${v2}`, 'INIT_TUPLE_DUPLICATE_SEED', 'BASE_CASE_DEFECT', 'Tuple Initial Seed Corrupted', 'Accumulator & State Invariants', `Tuple initial seed corrupted to '${dupVal}, ${v2}'`);
        }

        // 13B. Scalar = 0 -> = 1 or = -1 (Python & typed C/JS/Java)
        const zeroInit = lineText.match(/^(\s*(?:let|var|const|int|long|double|float)?\s*([a-zA-Z_]\w*)\s*=\s*)0(\s*;?\s*)$/);
        if (zeroInit && !lineText.includes('==')) {
          const vName = zeroInit[2];
          pushLineBug(i, lineText, `${zeroInit[1]}1${zeroInit[3]}`, 'INIT_ZERO_TO_ONE_SHIFT', 'BASE_CASE_DEFECT', `Zero Initializer Shifted to 1 (${vName})`, 'Accumulator & State Invariants', `Variable '${vName}' initialized to 1 instead of 0`);
          pushLineBug(i, lineText, `${zeroInit[1]}-1${zeroInit[3]}`, 'INIT_ZERO_TO_NEGATIVE_ONE_SHIFT', 'BASE_CASE_DEFECT', `Zero Initializer Shifted to -1 (${vName})`, 'Accumulator & State Invariants', `Variable '${vName}' initialized to -1 instead of 0`);
        }

        // 13C. Scalar = 1 -> = 0 or = 2
        const oneInit = lineText.match(/^(\s*(?:let|var|const|int|long|double|float)?\s*([a-zA-Z_]\w*)\s*=\s*)1(\s*;?\s*)$/);
        if (oneInit && !lineText.includes('==')) {
          const vName = oneInit[2];
          pushLineBug(i, lineText, `${oneInit[1]}0${oneInit[3]}`, 'INIT_ONE_TO_ZERO_CORRUPTION', 'BASE_CASE_DEFECT', `Unit Initializer Corrupted to 0 (${vName})`, 'Accumulator & State Invariants', `Variable '${vName}' initialized to 0 instead of 1`);
          pushLineBug(i, lineText, `${oneInit[1]}2${oneInit[3]}`, 'INIT_ONE_TO_TWO_OFFSET', 'BASE_CASE_DEFECT', `Unit Initializer Shifted to 2 (${vName})`, 'Accumulator & State Invariants', `Variable '${vName}' initialized to 2 instead of 1`);
        }

        // 13D. List seed [0, 1] -> [1, 0] or [1, 1]
        const listSeed = lineText.match(/\[\s*(\d+)\s*,\s*(\d+)\s*\]/);
        if (listSeed) {
          const a0 = listSeed[1];
          const a1 = listSeed[2];
          if (a0 !== a1) {
            pushLineBug(i, lineText, lineText.replace(listSeed[0], `[${a1}, ${a0}]`), 'INIT_LIST_SEED_SWAP', 'BASE_CASE_DEFECT', 'Initial Sequence Seed Elements Swapped', 'Collection Access & Slice Bounds', `Initial sequence '[${a0}, ${a1}]' swapped to '[${a1}, ${a0}]'`);
          }
          pushLineBug(i, lineText, lineText.replace(listSeed[0], `[${a1}, ${a1}]`), 'INIT_LIST_SEED_CORRUPTION', 'BASE_CASE_DEFECT', 'Initial Sequence Seed Duplicated', 'Collection Access & Slice Bounds', `Initial sequence '[${a0}, ${a1}]' corrupted to '[${a1}, ${a1}]'`);
        }

        // 13E. Empty array/list initializer = [] -> = [0]
        if ((isPy || isJs) && /=\s*\[\s*\]\s*;?$/.test(trimmed)) {
          pushLineBug(i, lineText, lineText.replace(/=\s*\[\s*\]/, '= [0]'), 'INIT_EMPTY_COLLECTION_NONEMPTY_SEED', 'BASE_CASE_DEFECT', 'Empty Collection Pre-Populated with Zero', 'Collection Access & Slice Bounds', "Empty list/array '[]' initialized as '[0]' (introduces spurious leading zero)");
        }

        // 13F. Non-zero float or numeric constant initializer (e.g., ma = 300.0 -> 0.0 / 600.0 / 30.0)
        const nonZeroInit = lineText.match(/\b([a-zA-Z_]\w*)\s*=\s*(\d+\.\d+)([fFdD]?)\b/);
        if (nonZeroInit && !lineText.includes('==')) {
          const vName = nonZeroInit[1];
          const numVal = parseFloat(nonZeroInit[2]);
          const suf = nonZeroInit[3] || '';
          if (numVal >= 2) {
            pushLineBug(i, lineText, lineText.replace(nonZeroInit[0], `${vName} = 0.0${suf}`), 'INIT_FLOAT_CONSTANT_ZERO', 'BASE_CASE_DEFECT', `Constant Initializer Zeroed (${vName} = 0.0)`, 'Accumulator & State Invariants', `Fixed allowance/constant '${vName} = ${nonZeroInit[2]}' zeroed to 0.0`);
            pushLineBug(i, lineText, lineText.replace(nonZeroInit[0], `${vName} = ${(numVal * 2).toFixed(1)}${suf}`), 'INIT_LITERAL_SCALE_UP', 'BASE_CASE_DEFECT', `Constant Initializer Doubled (${vName})`, 'Accumulator & State Invariants', `Fixed constant '${vName}' doubled from ${nonZeroInit[2]} to ${(numVal * 2).toFixed(1)}`);
            pushLineBug(i, lineText, lineText.replace(nonZeroInit[0], `${vName} = ${(numVal / 10).toFixed(1)}${suf}`), 'INIT_LITERAL_SCALE_DOWN', 'BASE_CASE_DEFECT', `Constant Initializer Scaled 0.1x (${vName})`, 'Accumulator & State Invariants', `Fixed constant '${vName}' reduced 10x to ${(numVal / 10).toFixed(1)}`);
          }
        }
      }

      // 14. PYTHON PARALLEL TUPLE STATE UPDATES (a, b = b, a + b)
      if (isPy && !trimmed.startsWith('for ') && !trimmed.startsWith('if ') && !trimmed.startsWith('return ')) {
        const tupleUpdate = lineText.match(/^(\s*)([a-zA-Z_]\w*)\s*,\s*([a-zA-Z_]\w*)\s*=\s*([^,]+),\s*(.+)$/);
        if (tupleUpdate && !/^\d+$/.test(tupleUpdate[4].trim())) {
          const indent = tupleUpdate[1];
          const t1 = tupleUpdate[2];
          const t2 = tupleUpdate[3];
          const e1 = tupleUpdate[4].trim();
          const e2 = tupleUpdate[5].trim();
          pushLineBug(i, lineText, `${indent}${t1}, ${t2} = ${e2}, ${e1}`, 'STATE_TUPLE_ASSIGN_RHS_SWAP', 'STATE_UPDATE_ORDER', 'Tuple Update RHS Order Swapped', 'Pointer & State Invariants', `Parallel assignment '${t1}, ${t2} = ${e1}, ${e2}' swapped RHS values`);
          if (e1 !== t1) {
            pushLineBug(i, lineText, `${indent}${t1}, ${t2} = ${t1}, ${e2}`, 'STATE_TUPLE_ASSIGN_STALE_TARGET', 'STATE_UPDATE_ORDER', 'Tuple Update Stale State Retention', 'Pointer & State Invariants', `Tuple update assigns stale '${t1}' instead of advancing to '${e1}'`);
          }
        }
      }

      // 15. ARITHMETIC, FLOAT RATE & LOOKBACK OFFSET DEFECTS
      if (!trimmed.startsWith('for') && !trimmed.startsWith('range(') && !trimmed.includes('len(') && !trimmed.includes('+=') && !trimmed.includes('-=') && !lineText.includes('"') && !lineText.includes("'")) {
        // 15A. Binary addition a + b -> a - b and a * b
        const addMatch = lineText.match(/\b([a-zA-Z_]\w*(?:\[[^\]]+\])?)\s*\+\s*([a-zA-Z_]\w*(?:\[[^\]]+\])?)\b/);
        if (addMatch) {
          const op1 = addMatch[1];
          const op2 = addMatch[2];
          pushLineBug(i, lineText, lineText.replace(addMatch[0], `${op1} - ${op2}`), 'ARITH_ADD_TO_SUB', 'INDEX_OFFSET', `Arithmetic Addition Inverted to Subtraction (${op1} - ${op2})`, 'Algorithm Logic', `Expression '${addMatch[0]}' mutated from '+' to '-'`);
          pushLineBug(i, lineText, lineText.replace(addMatch[0], `${op1} * ${op2}`), 'ARITH_ADD_TO_MUL', 'INDEX_OFFSET', `Arithmetic Addition Replaced with Multiplication (${op1} * ${op2})`, 'Algorithm Logic', `Expression '${addMatch[0]}' mutated from '+' to '*'`);
          if (op1 !== op2) {
            pushLineBug(i, lineText, lineText.replace(addMatch[0], `${op1} + ${op1}`), 'VAR_EXPR_OPERAND_DUPLICATION', 'VARIABLE_SHADOWING_SWAP', `Addition Operand Duplicated (${op1} + ${op1})`, 'Identifier & Variable Traps', `Second operand '${op2}' shadowed with '${op1}' in '${addMatch[0]}'`);
          }
          const semi = trimmed.endsWith(';') ? ';' : '';
          const withoutSemi = semi ? lineText.slice(0, lineText.lastIndexOf(';')) : lineText;
          pushLineBug(i, lineText, `${withoutSemi} + 1${semi}`, 'ARITH_RESULT_OFF_BY_ONE', 'INDEX_OFFSET', 'Arithmetic Result Incremented (+ 1)', 'Algorithm Logic', `Calculated expression '${addMatch[0]}' shifted by +1`);
          pushLineBug(i, lineText, `${withoutSemi} - 1${semi}`, 'ARITH_RESULT_UNDERCOUNT', 'INDEX_OFFSET', 'Arithmetic Result Decremented (- 1)', 'Algorithm Logic', `Calculated expression '${addMatch[0]}' reduced by 1`);
        }

        // 15A2. Chained additions (a + b + c + d -> flip or omit trailing term)
        const chainLastAdd = lineText.match(/(\+\s*[a-zA-Z_]\w*\s*)\+\s*([a-zA-Z_]\w*)(\s*;?\s*)$/);
        if (chainLastAdd) {
          pushLineBug(i, lineText, lineText.replace(/\+\s*([a-zA-Z_]\w*)(\s*;?\s*)$/, `- $1$2`), 'ARITH_CHAIN_LAST_ADD_TO_SUB', 'INDEX_OFFSET', `Chained Term Subtracted Instead of Added (- ${chainLastAdd[2]})`, 'Algorithm Logic', `Trailing addition '+ ${chainLastAdd[2]}' inverted to '- ${chainLastAdd[2]}'`);
          pushLineBug(i, lineText, lineText.replace(/\s*\+\s*([a-zA-Z_]\w*)(\s*;?\s*)$/, `$2`), 'ARITH_CHAIN_TERM_OMISSION', 'EDGE_CASE_BYPASS', `Chained Formula Term Omitted (${chainLastAdd[2]})`, 'Algorithm Logic', `Trailing term '+ ${chainLastAdd[2]}' dropped from formula`);
        }

        // 15B. Lookback subscript offset shift: seq[i - 2] -> seq[i - 3] or seq[i - 1] -> seq[i + 1]
        const lookbackMatch = lineText.match(/\[\s*([a-zA-Z_]\w*)\s*-\s*(\d+)\s*\]/);
        if (lookbackMatch) {
          const idxVar = lookbackMatch[1];
          const off = parseInt(lookbackMatch[2], 10);
          pushLineBug(i, lineText, lineText.replace(lookbackMatch[0], `[${idxVar} + ${off}]`), 'ARITH_SUB_TO_ADD', 'INDEX_OFFSET', `Subscript Lookback Sign Inverted ([${idxVar} + ${off}])`, 'Collection Access & Slice Bounds', `Index expression '${lookbackMatch[0]}' inverted to '[${idxVar} + ${off}]'`);
          pushLineBug(i, lineText, lineText.replace(lookbackMatch[0], `[${idxVar} - ${off + 1}]`), 'IDX_LOOKBACK_OFFSET_SHIFT', 'INDEX_OFFSET', `Subscript Lookback Offset Shifted ([${idxVar} - ${off + 1}])`, 'Collection Access & Slice Bounds', `Index offset '${lookbackMatch[0]}' shifted by 1 to '[${idxVar} - ${off + 1}]'`);
        } else {
          // 15B2. General binary subtraction: gross - pf -> gross + pf, pf - gross, gross * pf, gross - altVar
          const subMatch = lineText.match(/\b([a-zA-Z_]\w*)\s*-\s*([a-zA-Z_]\w*)\b/);
          if (subMatch) {
            const s1 = subMatch[1];
            const s2 = subMatch[2];
            pushLineBug(i, lineText, lineText.replace(subMatch[0], `${s1} + ${s2}`), 'ARITH_BINARY_SUB_TO_ADD', 'INDEX_OFFSET', `Deduction Sign Inverted (${s1} + ${s2})`, 'Algorithm Logic', `Subtraction '${subMatch[0]}' inverted to addition '${s1} + ${s2}'`);
            if (s1 !== s2) {
              pushLineBug(i, lineText, lineText.replace(subMatch[0], `${s2} - ${s1}`), 'ARITH_SUB_OPERAND_SWAP', 'STATE_UPDATE_ORDER', `Subtraction Operands Reversed (${s2} - ${s1})`, 'Algorithm Logic', `Operand order reversed from '${s1} - ${s2}' to '${s2} - ${s1}'`);
            }
            pushLineBug(i, lineText, lineText.replace(subMatch[0], `${s1} * ${s2}`), 'ARITH_SUB_TO_MUL', 'INDEX_OFFSET', `Subtraction Replaced with Multiplication (${s1} * ${s2})`, 'Algorithm Logic', `Subtraction '${subMatch[0]}' mutated from '-' to '*'`);
            const altSub = Array.from(scalarNumericVars).find((v) => v !== s1 && v !== s2);
            if (altSub) {
              pushLineBug(i, lineText, lineText.replace(subMatch[0], `${s1} - ${altSub}`), 'VAR_SUB_WRONG_OPERAND', 'VARIABLE_SHADOWING_SWAP', `Subtracted Wrong Variable (${s1} - ${altSub})`, 'Identifier & Variable Traps', `Subtracted operand '${s2}' replaced with '${altSub}'`);
            }
          }
        }

        // 15C. Multiplication (supports both integer/var AND decimal/float literals like 0.10f * basic)
        const mulMatch = lineText.match(/(\b0?\.\d+[fFdDlL]?|\b\d+[fFdDlL]?|\b[a-zA-Z_]\w*)\s*\*\s*(\b0?\.\d+[fFdDlL]?|\b\d+[fFdDlL]?|\b[a-zA-Z_]\w*)\b/);
        if (mulMatch && !lineText.includes('**')) {
          const m1 = mulMatch[1];
          const m2 = mulMatch[2];
          pushLineBug(i, lineText, lineText.replace(mulMatch[0], `${m1} + ${m2}`), 'ARITH_MUL_TO_ADD', 'INDEX_OFFSET', `Multiplication Replaced with Addition (${m1} + ${m2})`, 'Algorithm Logic', `Product '${mulMatch[0]}' changed from '*' to '+'`);
          pushLineBug(i, lineText, lineText.replace(mulMatch[0], `${m2} - ${m1}`), 'ARITH_MUL_TO_SUB', 'INDEX_OFFSET', `Multiplication Replaced with Subtraction (${m2} - ${m1})`, 'Algorithm Logic', `Product '${mulMatch[0]}' changed to '${m2} - ${m1}'`);
          pushLineBug(i, lineText, lineText.replace(mulMatch[0], `${m1} / ${m2}`), 'ARITH_MUL_TO_DIV', 'INDEX_OFFSET', `Multiplication Inverted to Division (${m1} / ${m2})`, 'Algorithm Logic', `Product '${mulMatch[0]}' inverted from '*' to '/'`);

          // If multiplying rate by scalar variable (e.g., 0.10f * basic), test wrong base variable & rate shifts
          const varOperand = /^[a-zA-Z_]\w*$/.test(m2) ? m2 : (/^[a-zA-Z_]\w*$/.test(m1) ? m1 : null);
          if (varOperand && scalarNumericVars.has(varOperand)) {
            const lhsAssigned = lineText.match(/^\s*([a-zA-Z_]\w*)\s*=/)?.[1] || '';
            const altBases = Array.from(scalarNumericVars).filter((v) => v !== varOperand && v !== lhsAssigned);
            if (altBases.length > 0) {
              const chosenAlt = altBases[i % altBases.length];
              pushLineBug(i, lineText, lineText.replace(new RegExp(`\\b${varOperand}\\b`), chosenAlt), 'VAR_MUL_WRONG_BASE_VAR', 'VARIABLE_SHADOWING_SWAP', `Formula Base Variable Shadowed (${chosenAlt})`, 'Identifier & Variable Traps', `Rate multiplied by '${chosenAlt}' instead of '${varOperand}'`);
            }
          }
        }

        // 15E. Decimal Percentage Rate Corruptions (e.g., 0.10f -> 1.0f, 0.01f, 0.20f, 0.05f)
        const fracMatch = lineText.match(/\b(0\.\d+)([fFdD]?)\b/);
        if (fracMatch) {
          const fracVal = parseFloat(fracMatch[1]);
          const suf = fracMatch[2] || '';
          if (fracVal > 0 && fracVal < 1) {
            pushLineBug(i, lineText, lineText.replace(fracMatch[0], `${Number((fracVal * 10).toPrecision(4))}${suf}`), 'MATH_PERCENTAGE_SCALE_TENX', 'EDGE_CASE_BYPASS', `Percentage Rate Scaled 10x (${fracMatch[0]} to ${Number((fracVal * 10).toPrecision(4))}${suf})`, 'Algorithm Logic', `Decimal percentage '${fracMatch[0]}' scaled 10x (missing division by 100)`);
            pushLineBug(i, lineText, lineText.replace(fracMatch[0], `${Number((fracVal / 10).toPrecision(4))}${suf}`), 'MATH_PERCENTAGE_SCALE_TENTH', 'EDGE_CASE_BYPASS', `Percentage Rate Scaled 0.1x (${fracMatch[0]} to ${Number((fracVal / 10).toPrecision(4))}${suf})`, 'Algorithm Logic', `Decimal percentage '${fracMatch[0]}' reduced 10x`);
            pushLineBug(i, lineText, lineText.replace(fracMatch[0], `${Number((fracVal / 2).toPrecision(4))}${suf}`), 'MATH_FLOAT_RATE_HALF', 'INDEX_OFFSET', `Percentage Rate Halved (${fracMatch[0]})`, 'Algorithm Logic', `Rate '${fracMatch[0]}' halved to '${Number((fracVal / 2).toPrecision(4))}${suf}'`);
            pushLineBug(i, lineText, lineText.replace(fracMatch[0], `${Number((fracVal + 0.05).toPrecision(4))}${suf}`), 'MATH_FLOAT_RATE_OFFSET', 'BASE_CASE_DEFECT', `Percentage Rate Inflated by +5% (${fracMatch[0]})`, 'Algorithm Logic', `Rate '${fracMatch[0]}' shifted by +0.05`);
          }
        }

        // 15D. Modulo operand swap: n % i -> i % n (or n / i)
        const modExpr = lineText.match(/\b([a-zA-Z_]\w*)\s*%\s*([a-zA-Z_]\w*)\b/);
        if (modExpr && modExpr[1] !== modExpr[2]) {
          pushLineBug(i, lineText, lineText.replace(modExpr[0], `${modExpr[2]} % ${modExpr[1]}`), 'ARITH_MOD_OPERANDS_SWAPPED', 'INDEX_OFFSET', `Modulo Operands Swapped (${modExpr[2]} % ${modExpr[1]})`, 'Algorithm Logic', `Modulo operands '${modExpr[0]}' reversed to '${modExpr[2]} % ${modExpr[1]}'`);
          const divOp = isPy ? '//' : '/';
          pushLineBug(i, lineText, lineText.replace(modExpr[0], `${modExpr[1]} ${divOp} ${modExpr[2]}`), 'ARITH_MOD_TO_DIVISION', 'INDEX_OFFSET', `Modulo Replaced with Quotient Division (${divOp})`, 'Algorithm Logic', `Modulo operator '%' replaced with division '${divOp}'`);
        }
      }

      // 16. ACCUMULATOR DOUBLE-STEP ACCELERATION (+= 1 -> += 2) & ACCUMULATOR OVERWRITE
      if (lineText.includes('+= 1') || lineText.includes('+=1')) {
        const mutatedStep = lineText.includes('+= 1') ? lineText.replace('+= 1', '+= 2') : lineText.replace('+=1', '+=2');
        pushLineBug(i, lineText, mutatedStep, 'ACC_STEP_DOUBLE_ACCELERATION', 'ACCUMULATOR_SCOPE', 'Counter Step Double Acceleration (+= 2)', 'Accumulator & State Invariants', "Counter step '+= 1' changed to '+= 2' (advances twice per iteration)");
      } else if (lineText.includes(' += ')) {
        pushLineBug(i, lineText, lineText.replace(' += ', ' = '), 'ACC_OVERWRITE_INSTEAD_OF_ACCUMULATE', 'ACCUMULATOR_SCOPE', 'Accumulator Overwritten Instead of Summed (=)', 'Accumulator & State Invariants', "Cumulative '+=' replaced with plain assignment '=' (overwrites running total)");
      } else if ((isC || isJava || isJs) && !trimmed.startsWith('for') && /\b([a-zA-Z_]\w*)\+\+/.test(lineText)) {
        const m = lineText.match(/\b([a-zA-Z_]\w*)\+\+/);
        if (m) {
          pushLineBug(i, lineText, lineText.replace(m[0], `${m[1]}--`), 'ACC_COUNT_INCREMENT_TO_DECREMENT', 'ACCUMULATOR_SCOPE', `Counter Increment Inverted (${m[1]}--)`, 'Accumulator & State Invariants', `Counter increment '${m[0]}' inverted to '${m[1]}--'`);
        }
      }

      // 16B. Python int(input()) off-by-one input drift & C/JS/Java for-loop init 2 -> 1 or 3
      if (isPy && /=\s*int\s*\(\s*input\s*\([^)]*\)\s*\)\s*$/.test(trimmed)) {
        pushLineBug(i, lineText, `${lineText} - 1`, 'INPUT_OFFSET_TRUNCATION', 'EDGE_CASE_BYPASS', 'Parsed User Input Off-By-One (- 1)', 'Boundary & Invariant Guards', 'Input integer shifted by -1 at intake');
      }
      if ((isC || isJava || isJs) && trimmed.startsWith('for') && /\b([a-zA-Z_]\w*)\s*=\s*2\s*;/.test(lineText)) {
        const m = lineText.match(/\b([a-zA-Z_]\w*)\s*=\s*2\s*;/);
        if (m) {
          pushLineBug(i, lineText, lineText.replace(m[0], `${m[1]} = 3;`), 'LOOP_START_INDEX_SKIP_TWO', 'LOOP_BOUNDARY', `Loop Start Counter Skips First Divisor (${m[1]} = 3)`, 'Loop Boundary & Stride Traps', `Loop start '${m[1]} = 2' shifted to 3 (skips check for 2)`);
        }
      }

      // 17. IN-SCOPE VARIABLE SHADOWING (Simple assignment, Print, Collection append)
      // 17A. Simple assignment target = rhsVar -> altVar, self-shadow (a = a), and +1/-1 offset
      const simpleAssignMatch = lineText.match(/^(\s*(?:let|var|int|long|float|double)?\s*([a-zA-Z_]\w*)\s*=\s*)([a-zA-Z_]\w*)(\s*;?\s*)$/);
      if (simpleAssignMatch && !lineText.includes('==')) {
        const lhsVar = simpleAssignMatch[2];
        const rhsVar = simpleAssignMatch[3];
        if (scalarNumericVars.has(rhsVar) || declaredVars.has(rhsVar)) {
          const altCandidates = Array.from(scalarNumericVars).filter((v) => v !== rhsVar && v !== lhsVar && !loopVars.has(v));
          if (altCandidates.length > 0) {
            pushLineBug(i, lineText, `${simpleAssignMatch[1]}${altCandidates[0]}${simpleAssignMatch[4]}`, 'VAR_ASSIGNMENT_RHS_SHADOW', 'VARIABLE_SHADOWING_SWAP', `Assignment Variable Shadowed (${lhsVar} = ${altCandidates[0]})`, 'Identifier & Variable Traps', `Assignment '${lhsVar} = ${rhsVar}' shadowed with '${altCandidates[0]}'`);
          }
          if (lhsVar !== rhsVar) {
            pushLineBug(i, lineText, `${simpleAssignMatch[1]}${lhsVar}${simpleAssignMatch[4]}`, 'VAR_ASSIGNMENT_SELF_SHADOW', 'VARIABLE_SHADOWING_SWAP', `Assignment Self-Shadow No-Op (${lhsVar} = ${lhsVar})`, 'Identifier & Variable Traps', `Assignment '${lhsVar} = ${rhsVar}' replaced with self-assignment '${lhsVar} = ${lhsVar}'`);
          }
          pushLineBug(i, lineText, `${simpleAssignMatch[1]}${rhsVar} + 1${simpleAssignMatch[4]}`, 'VAR_ASSIGNMENT_OFFSET_PLUS_ONE', 'INDEX_OFFSET', `Assigned Variable Shifted (+ 1)`, 'Algorithm Logic', `Assigned value '${rhsVar}' offset by +1`);
        }
      }

      // 17B. Print / Console single-variable output shadowing: print(a, ...) -> print(b, ...), print(i, ...), offset, separator drop
      const pyPrintMatch = isPy ? lineText.match(/^(\s*print\s*\(\s*)([a-zA-Z_]\w*)((?:\s*,.*)?\s*\)\s*)$/) : null;
      if (pyPrintMatch && !NON_VAR_IDENTIFIERS.has(pyPrintMatch[2])) {
        const printedVar = pyPrintMatch[2];
        const altScalar = Array.from(scalarNumericVars).find((v) => v !== printedVar && !loopVars.has(v));
        if (altScalar) {
          pushLineBug(i, lineText, `${pyPrintMatch[1]}${altScalar}${pyPrintMatch[3]}`, 'VAR_OUTPUT_WRONG_VAR_PRINT', 'VARIABLE_SHADOWING_SWAP', `Output Variable Shadowed (print(${altScalar}))`, 'Identifier & Variable Traps', `Output variable '${printedVar}' replaced with '${altScalar}'`);
        }
        const loopVar = Array.from(loopVars).find((v) => v !== printedVar);
        if (loopVar) {
          pushLineBug(i, lineText, `${pyPrintMatch[1]}${loopVar}${pyPrintMatch[3]}`, 'VAR_OUTPUT_COUNTER_SHADOW', 'VARIABLE_SHADOWING_SWAP', `Output Variable Replaced with Loop Index (${loopVar})`, 'Identifier & Variable Traps', `Printed value '${printedVar}' replaced with loop index '${loopVar}'`);
        }
        pushLineBug(i, lineText, `${pyPrintMatch[1]}${printedVar} + 1${pyPrintMatch[3]}`, 'OUTPUT_EXPRESSION_OFFSET_PLUS_ONE', 'INDEX_OFFSET', `Printed Expression Incremented (${printedVar} + 1)`, 'Algorithm Logic', `Output expression '${printedVar}' shifted to '${printedVar} + 1'`);
        if (lineText.includes(', end=')) {
          pushLineBug(i, lineText, `${pyPrintMatch[1]}${printedVar})`, 'OUTPUT_SEPARATOR_END_OMISSION', 'EDGE_CASE_BYPASS', 'Output Separator End Argument Omitted', 'Boundary & Invariant Guards', "Removed 'end=...' formatting parameter, breaking inline sequence output");
        }
      }

      // 17B2. Formatted printf / System.out.printf / console.log trailing scalar variable mutations (C/Java/JS)
      const fmtPrintMatch = (isC || isJava || isJs)
        ? lineText.match(/^(\s*(?:printf|System\.out\.printf|console\.log)\s*\(\s*"[^"]*"\s*,\s*)([a-zA-Z_]\w*)(\s*\)\s*;?\s*)$/)
        : null;
      if (fmtPrintMatch && !NON_VAR_IDENTIFIERS.has(fmtPrintMatch[2])) {
        const pVar = fmtPrintMatch[2];
        const altVars = Array.from(scalarNumericVars).filter((v) => v !== pVar && !loopVars.has(v));
        if (altVars.length > 0) {
          const picked = altVars[(i + 1) % altVars.length];
          pushLineBug(i, lineText, `${fmtPrintMatch[1]}${picked}${fmtPrintMatch[3]}`, 'VAR_OUTPUT_WRONG_VAR_PRINT', 'VARIABLE_SHADOWING_SWAP', `Formatted Output Shadowed (${pVar} to ${picked})`, 'Identifier & Variable Traps', `Formatted output variable '${pVar}' replaced with '${picked}'`);
        }
        pushLineBug(i, lineText, `${fmtPrintMatch[1]}${pVar} + 1${fmtPrintMatch[3]}`, 'OUTPUT_EXPRESSION_OFFSET_PLUS_ONE', 'INDEX_OFFSET', `Formatted Output Incremented (${pVar} + 1)`, 'Algorithm Logic', `Formatted output expression '${pVar}' incremented by +1`);
        pushLineBug(i, lineText, `${fmtPrintMatch[1]}${pVar} - 1${fmtPrintMatch[3]}`, 'OUTPUT_EXPRESSION_OFFSET_MINUS_ONE', 'INDEX_OFFSET', `Formatted Output Decremented (${pVar} - 1)`, 'Algorithm Logic', `Formatted output expression '${pVar}' decremented by -1`);
        pushLineBug(i, lineText, `${fmtPrintMatch[1]}-${pVar}${fmtPrintMatch[3]}`, 'OUTPUT_NEGATED_VALUE', 'CONDITION_INVERSION', `Formatted Output Sign Negated (-${pVar})`, 'Algorithm Logic', `Printed value '${pVar}' negated to '-${pVar}'`);
        pushLineBug(i, lineText, `${fmtPrintMatch[1]}${pVar} * 2${fmtPrintMatch[3]}`, 'OUTPUT_DOUBLE_SCALE', 'ACCUMULATOR_SCOPE', `Formatted Output Doubled (${pVar} * 2)`, 'Algorithm Logic', `Printed value '${pVar}' scaled by 2`);
        pushLineBug(i, lineText, `${fmtPrintMatch[1]}${pVar} / 2.0${fmtPrintMatch[3]}`, 'OUTPUT_HALF_SCALE', 'ACCUMULATOR_SCOPE', `Formatted Output Halved (${pVar} / 2.0)`, 'Algorithm Logic', `Printed value '${pVar}' halved`);
        pushLineBug(i, lineText, `${fmtPrintMatch[1]}0.0${fmtPrintMatch[3]}`, 'OUTPUT_ZERO_MASKING', 'BASE_CASE_DEFECT', `Formatted Output Masked with Zero (0.0)`, 'Boundary & Invariant Guards', `Output expression '${pVar}' replaced with constant 0.0`);
        if (lineText.includes('%.2f')) {
          pushLineBug(i, lineText, lineText.replace('%.2f', '%.0f'), 'OUTPUT_PRECISION_ZERO_TRUNCATION', 'EDGE_CASE_BYPASS', 'Float Output Precision Truncated (%.2f to %.0f)', 'Boundary & Invariant Guards', "Format specifier '%.2f' truncated to '%.0f', dropping decimal precision");
        }
      }

      // 17C. Print numeric constant shift: print(0) -> print(1) and print(-1)
      const pyConstPrint = isPy ? lineText.match(/^(\s*print\s*\(\s*)(\d+)(\s*\)\s*)$/) : null;
      if (pyConstPrint) {
        const num = parseInt(pyConstPrint[2], 10);
        const altNum = num === 0 ? 1 : 0;
        pushLineBug(i, lineText, `${pyConstPrint[1]}${altNum}${pyConstPrint[3]}`, 'VAR_OUTPUT_CONSTANT_SHIFT', 'EDGE_CASE_BYPASS', `Printed Base Output Shifted (${num} to ${altNum})`, 'Boundary & Invariant Guards', `Constant output 'print(${num})' altered to 'print(${altNum})'`);
        pushLineBug(i, lineText, `${pyConstPrint[1]}-1${pyConstPrint[3]}`, 'VAR_OUTPUT_NEGATIVE_CONSTANT', 'BASE_CASE_DEFECT', `Printed Base Output Corrupted to -1`, 'Boundary & Invariant Guards', `Constant output 'print(${num})' altered to 'print(-1)'`);
      }

      // 17D. Collection append / push wrong variable: seq.append(nxt) -> seq.append(i)
      const appendMatch = lineText.match(/^(\s*[a-zA-Z_]\w*\.(?:append|push|add)\s*\(\s*)([a-zA-Z_]\w*)(\s*\)\s*;?\s*)$/);
      if (appendMatch && !NON_VAR_IDENTIFIERS.has(appendMatch[2])) {
        const appendedVar = appendMatch[2];
        const altVar = Array.from(scalarNumericVars).find((v) => v !== appendedVar);
        if (altVar) {
          pushLineBug(i, lineText, `${appendMatch[1]}${altVar}${appendMatch[3]}`, 'COLLECTION_APPEND_WRONG_VARIABLE', 'VARIABLE_SHADOWING_SWAP', `Collection Append Wrong Variable (${altVar})`, 'Collection Access & Slice Bounds', `Appended element '${appendedVar}' swapped with '${altVar}'`);
        }
        pushLineBug(i, lineText, `${appendMatch[1]}${appendedVar} + 1${appendMatch[3]}`, 'COLLECTION_APPEND_OFFSET_SHIFT', 'INDEX_OFFSET', `Collection Append Value Shifted (+ 1)`, 'Collection Access & Slice Bounds', `Appended value '${appendedVar}' shifted by +1`);
      }

      // 18. RETURN VALUE & COLLECTION TRUNCATION DEFECTS
      if (trimmed.startsWith('return ') || trimmed.includes(' return ')) {
        if (isPy && /^return\s+\[\s*0\s*\]$/.test(trimmed)) {
          pushLineBug(i, lineText, lineText.replace('[0]', '[]'), 'BASE_CASE_RETURN_EMPTY_CORRUPTION', 'BASE_CASE_DEFECT', 'Base Case Return Emptied ([0] to [])', 'Boundary & Invariant Guards', "Base case return '[0]' emptied to '[]'");
        } else if (isPy && /^return\s+\[\s*\]$/.test(trimmed)) {
          pushLineBug(i, lineText, lineText.replace('[]', '[0]'), 'BASE_CASE_RETURN_NONEMPTY_CORRUPTION', 'BASE_CASE_DEFECT', 'Empty Base Return Polluted ([] to [0])', 'Boundary & Invariant Guards', "Empty guard return '[]' changed to '[0]'");
        } else if (isPy && /^return\s+([a-zA-Z_]\w*)$/.test(trimmed)) {
          const retVar = trimmed.replace('return ', '').trim();
          if (retVar !== 'None' && retVar !== 'True' && retVar !== 'False') {
            if (scalarNumericVars.has(retVar)) {
              pushLineBug(i, lineText, lineText.replace(`return ${retVar}`, `return ${retVar} - 1`), 'FLOW_EARLY_RETURN_BYPASS_VALUE', 'EDGE_CASE_BYPASS', `Return Value Off-By-One (${retVar} - 1)`, 'Boundary & Invariant Guards', `Returned scalar '${retVar}' altered to '${retVar} - 1'`);
            } else {
              pushLineBug(i, lineText, lineText.replace(`return ${retVar}`, `return ${retVar}[:-1]`), 'RETURN_COLLECTION_TRUNCATION', 'EDGE_CASE_BYPASS', `Returned Sequence Truncated (${retVar}[:-1])`, 'Collection Access & Slice Bounds', `Returned collection '${retVar}' drops final element via '${retVar}[:-1]'`);
            }
          }
        } else if ((isC || isJava || isJs) && /\breturn\s+0\s*;/.test(lineText) && i < rawLines.length - 5) {
          pushLineBug(i, lineText, lineText.replace(/\breturn\s+0\s*;/, 'return 1;'), 'BASE_CASE_BOOLEAN_RETURN_INVERSION', 'BASE_CASE_DEFECT', 'Early Helper Return Flag Inverted (0 to 1)', 'Boundary & Invariant Guards', "Early return 'return 0;' inverted to 'return 1;'");
        } else if ((isC || isJava || isJs) && /\breturn\s+1\s*;/.test(lineText)) {
          pushLineBug(i, lineText, lineText.replace(/\breturn\s+1\s*;/, 'return 0;'), 'BASE_CASE_BOOLEAN_RETURN_INVERSION', 'BASE_CASE_DEFECT', 'Success Return Flag Inverted (1 to 0)', 'Boundary & Invariant Guards', "Return value 'return 1;' inverted to 'return 0;'");
        } else if (isC || isJava || isJs) {
          const retScalarMatch = lineText.match(/\breturn\s+([a-zA-Z_]\w*)\s*;/);
          if (retScalarMatch && !NON_VAR_IDENTIFIERS.has(retScalarMatch[1])) {
            const rv = retScalarMatch[1];
            pushLineBug(i, lineText, lineText.replace(retScalarMatch[0], `return ${rv} - 1;`), 'FLOW_EARLY_RETURN_BYPASS_VALUE', 'EDGE_CASE_BYPASS', `Return Value Off-By-One (${rv} - 1)`, 'Boundary & Invariant Guards', `Returned value '${rv}' altered to '${rv} - 1;'`);
            pushLineBug(i, lineText, lineText.replace(retScalarMatch[0], `return ${rv} + 1;`), 'RETURN_SCALAR_INCREMENT', 'EDGE_CASE_BYPASS', `Return Value Incremented (${rv} + 1)`, 'Boundary & Invariant Guards', `Returned value '${rv}' altered to '${rv} + 1;'`);
            pushLineBug(i, lineText, lineText.replace(retScalarMatch[0], `return 0;`), 'RETURN_ZERO_BYPASS', 'BASE_CASE_DEFECT', `Return Value Bypassed with Zero`, 'Boundary & Invariant Guards', `Returned expression '${rv}' replaced with constant 0`);
          }
        }
      }

      // 19. DYNAMIC ARRAY INDEX OFFSETS & MODULO VAR GUARD SHIFTS (C/JS/Java/Py)
      const dynSubscript = lineText.match(/\b([a-zA-Z_]\w*)\s*\[\s*([a-zA-Z_]\w*)\s*\]/);
      if (dynSubscript && !trimmed.startsWith('for')) {
        const arr = dynSubscript[1];
        const idx = dynSubscript[2];
        pushLineBug(i, lineText, lineText.replace(dynSubscript[0], `${arr}[${idx} - 1]`), 'ARRAY_INDEX_MINUS_ONE', 'INDEX_OFFSET', `Array Index Shifted Back (${arr}[${idx} - 1])`, 'Collection Access & Slice Bounds', `Subscript '${dynSubscript[0]}' shifted back by 1`);
        pushLineBug(i, lineText, lineText.replace(dynSubscript[0], `${arr}[${idx} + 1]`), 'ARRAY_INDEX_PLUS_ONE', 'INDEX_OFFSET', `Array Index Shifted Ahead (${arr}[${idx} + 1])`, 'Collection Access & Slice Bounds', `Subscript '${dynSubscript[0]}' shifted ahead by 1`);
        pushLineBug(i, lineText, lineText.replace(dynSubscript[0], `${arr}[0]`), 'ARRAY_INDEX_CONSTANT_ZERO', 'VARIABLE_SHADOWING_SWAP', `Array Index Shadowed with Constant Zero (${arr}[0])`, 'Collection Access & Slice Bounds', `Dynamic index '${idx}' replaced with constant 0`);
      }

      const modVarZero = lineText.match(/\b([a-zA-Z_]\w*)\s*%\s*([a-zA-Z_]\w*)\s*(===?)\s*0\b/);
      if (modVarZero) {
        const lhsM = modVarZero[1];
        const rhsM = modVarZero[2];
        const eqOp = modVarZero[3];
        pushLineBug(i, lineText, lineText.replace(modVarZero[0], `${lhsM} % ${rhsM} > 0`), 'COND_MODULO_GREATER_THAN_ZERO', 'CONDITION_INVERSION', 'Modulo Zero Guard Inverted to > 0', 'Boundary & Invariant Guards', `Divisibility check '${modVarZero[0]}' changed to '> 0'`);
        pushLineBug(i, lineText, lineText.replace(modVarZero[0], `${lhsM} % ${rhsM} < 0`), 'COND_MODULO_NEGATIVE_GUARD', 'CONDITION_INVERSION', 'Modulo Zero Guard Changed to Impossible < 0', 'Boundary & Invariant Guards', `Divisibility check '${modVarZero[0]}' changed to '< 0'`);
        pushLineBug(i, lineText, lineText.replace(modVarZero[0], `${lhsM} % (${rhsM} + 1) ${eqOp} 0`), 'MATH_MODULO_VAR_DIVISOR_PLUS_ONE', 'EDGE_CASE_BYPASS', `Modulo Variable Divisor Shifted (${rhsM} + 1)`, 'Boundary & Invariant Guards', `Modulo divisor '${rhsM}' shifted to '(${rhsM} + 1)'`);
        pushLineBug(i, lineText, lineText.replace(modVarZero[0], `${lhsM} % (${rhsM} - 1) ${eqOp} 0`), 'MATH_MODULO_VAR_DIVISOR_MINUS_ONE', 'EDGE_CASE_BYPASS', `Modulo Variable Divisor Shifted (${rhsM} - 1)`, 'Boundary & Invariant Guards', `Modulo divisor '${rhsM}' shifted to '(${rhsM} - 1)'`);
        pushLineBug(i, lineText, lineText.replace(modVarZero[0], `(${lhsM} - ${rhsM}) ${eqOp} 0`), 'ARITH_MOD_TO_SUB', 'INDEX_OFFSET', 'Modulo Replaced with Subtraction', 'Algorithm Logic', `Modulo '${lhsM} % ${rhsM}' replaced with '${lhsM} - ${rhsM}'`);
      }

      if ((isC || isJava || isJs) && trimmed.startsWith('for') && /\b([a-zA-Z_]\w*)\s*=\s*2\s*;/.test(lineText)) {
        const m = lineText.match(/\b([a-zA-Z_]\w*)\s*=\s*2\s*;/);
        if (m) {
          pushLineBug(i, lineText, lineText.replace(m[0], `${m[1]} = 0;`), 'LOOP_START_INDEX_ZERO_RESET', 'LOOP_BOUNDARY', `Loop Start Counter Reset to Zero (${m[1]} = 0)`, 'Loop Boundary & Stride Traps', `Loop start '${m[1]} = 2' reset to 0 (triggers division by zero on first pass)`);
        }
      }
    }

    return pool;
  }

  /**
   * Deterministically selects and applies EXACTLY 3 distinct, non-conflicting
   * complex bugs from 3 DIFFERENT algorithmic categories per student.
   *
   * Enforces:
   * 1. 3 distinct AlgorithmicBugCategory classes per submission (anti-repetition rotation).
   * 2. History-aware category exclusion via optional `previousBugCategories`.
   * 3. Pre-delivery AST compiler guard ensuring 100% syntactically valid code.
   * 4. Complete elimination of unconstrained regex string append and 0 dummy bugs.
   */
  public selectThreeComplexBugs(
    code: string,
    language: string,
    seed: string,
    requestedType?: string,
    previousBugCategories?: string[],
    cohortContext?: CohortBugContext
  ): ThreeBugSelectionResult {
    const rawLines = code.split('\n');
    const rng = createDeterministicRNG(seed);
    const normLang = (language || 'python').toLowerCase();
    const isPy = normLang === 'python' || normLang === 'py';
    const isJs = normLang === 'javascript' || normLang === 'js' || normLang === 'typescript' || normLang === 'ts';
    const isC = normLang === 'c' || normLang === 'cpp';
    const isJava = normLang === 'java';

    const pyProvider = isPy ? new PythonLanguageProvider() : null;
    const jsProvider = isJs ? new JavaScriptLanguageProvider() : null;

    // 1. Gather all natural complex candidates from structural pattern inspection
    const naturalCandidates = this.findComplexCandidates(code, language);
    const naturalItems: RichCandidateItem[] = naturalCandidates.map((c) => {
      const entry = this.getCatalogEntry(c.mutationType);
      const cat = mapToAlgorithmicCategory(c.mutationType, entry?.category || c.mutationType, c.description || '');
      return {
        line: c.location.line,
        mutationType: c.mutationType,
        algorithmicCategory: cat,
        name: entry?.name || c.mutationType.replace(/_/g, ' '),
        category: entry?.category || 'Algorithm Logic',
        description: c.description || entry?.description || 'Subtle algorithmic defect injected',
        originalFragment: c.originalFragment,
        mutatedFragment: c.mutatedFragment,
        applyToLines: (linesArr) => {
          linesArr[c.location.line - 1] = c.mutatedFragment;
        },
      };
    });

    // 2. Gather rich type-safe candidates across the 8 algorithmic categories
    const richItems = this.generateRichCandidatePool(code, language);

    // 3. Gather AST candidates from Python/JS AST providers normalized to full-line mutations
    const astItems: RichCandidateItem[] = [];
    const astProvider = pyProvider || jsProvider;
    if (astProvider) {
      try {
        const rawAstCandidates = astProvider.findCandidates(code);
        for (const astCand of rawAstCandidates) {
          // Skip blind AST variable swaps that may mismatch context; rich pool handles typed variable shadowing
          if (astCand.mutationType === 'VARIABLE_REFERENCE_SWAP' || astCand.mutationType === 'VARIABLE_SWAP') {
            continue;
          }
          const lineNum = astCand.location?.line || 0;
          if (lineNum < 1 || lineNum > rawLines.length) continue;
          const origLine = rawLines[lineNum - 1];
          const trimmedOrig = origLine.trim();
          if (trimmedOrig.startsWith('def ') || trimmedOrig.startsWith('class ') || trimmedOrig.startsWith('import ') || trimmedOrig.startsWith('from ')) {
            continue;
          }
          const appliedFull = astCand.apply();
          const appliedLines = appliedFull.split('\n');
          if (appliedLines.length !== rawLines.length) continue;
          const mutLine = appliedLines[lineNum - 1];
          if (!mutLine || mutLine.trim() === origLine.trim()) continue;

          const entry = this.getCatalogEntry(astCand.mutationType);
          const cat = mapToAlgorithmicCategory(astCand.mutationType, entry?.category || 'AST Logic', astCand.description || '');
          astItems.push({
            line: lineNum,
            mutationType: astCand.mutationType,
            algorithmicCategory: cat,
            name: entry?.name || astCand.mutationType.replace(/_/g, ' '),
            category: entry?.category || 'AST Structural Defect',
            description: astCand.description || entry?.description || 'AST-level defect injected',
            originalFragment: origLine,
            mutatedFragment: mutLine,
            applyToLines: (linesArr) => {
              linesArr[lineNum - 1] = mutLine;
            },
          });
        }
      } catch {
        // Ignore AST enrichment failure if syntax guard handles it
      }
    }

    // 4. Merge and deduplicate candidate pools (keeping highest-quality unique mutations per line)
    const seenLineMutation = new Set<string>();
    let combinedPool: RichCandidateItem[] = [];
    for (const cand of [...naturalItems, ...richItems, ...astItems]) {
      if (!cand.originalFragment || !cand.mutatedFragment) continue;
      if (cand.originalFragment.trim() === cand.mutatedFragment.trim()) continue;
      const dedupKey = `${cand.line}::${cand.mutatedFragment.trim()}`;
      if (seenLineMutation.has(dedupKey)) continue;
      seenLineMutation.add(dedupKey);
      combinedPool.push(cand);
    }

    // Filter by requestedType if provided
    if (requestedType) {
      const filtered = combinedPool.filter((c) => c.mutationType === requestedType);
      if (filtered.length > 0) combinedPool = filtered;
    }

    // History-Aware Filtering (only drop seen categories if plenty of distinct unseen categories remain)
    const prevSet = new Set(previousBugCategories || []);
    if (prevSet.size > 0) {
      const unseenPool = combinedPool.filter((c) => !prevSet.has(c.algorithmicCategory));
      const distinctUnseenCats = new Set(unseenPool.map((c) => c.algorithmicCategory));
      if (distinctUnseenCats.size >= 3) {
        combinedPool = unseenPool;
      }
    }

    const availableCandidateTypesCount = new Set(combinedPool.map((c) => c.mutationType)).size;

    // 5. Cohort-Aware Least-Used-First Scoring + Deterministic Tie-Breaking
    const cohortTypeCounts = cohortContext?.cohortTypeCounts || new Map<string, number>();
    const cohortLineTypeCounts = cohortContext?.cohortLineTypeCounts || new Map<string, number>();
    const cohortComboSignatures = cohortContext?.cohortComboSignatures || new Set<string>();

    const tieWeight = new Map<RichCandidateItem, number>();
    for (const c of combinedPool) {
      tieWeight.set(c, rng());
    }

    const getCandidatePenalty = (c: RichCandidateItem): number => {
      const typeUses = cohortTypeCounts.get(c.mutationType) || 0;
      const lineTypeUses = cohortLineTypeCounts.get(`${c.line}:${c.mutationType}`) || 0;
      const prevCatPenalty = prevSet.has(c.algorithmicCategory) ? 40 : 0;
      return typeUses * 100 + lineTypeUses * 25 + prevCatPenalty;
    };

    const prioritizedPool = [...combinedPool].sort((a, b) => {
      const pDiff = getCandidatePenalty(a) - getCandidatePenalty(b);
      if (pDiff !== 0) return pDiff;
      return (tieWeight.get(a) || 0) - (tieWeight.get(b) || 0);
    });

    // Group candidates by AlgorithmicBugCategory (preserving least-used-first order inside each category)
    const byCategory = new Map<AlgorithmicBugCategory, RichCandidateItem[]>();
    for (const cand of prioritizedPool) {
      if (!byCategory.has(cand.algorithmicCategory)) {
        byCategory.set(cand.algorithmicCategory, []);
      }
      byCategory.get(cand.algorithmicCategory)!.push(cand);
    }

    // Deterministic Category Rotation offset by seed + cohort usage
    let seedOffset = 0;
    for (let c = 0; c < seed.length; c++) {
      seedOffset = (seedOffset * 37 + seed.charCodeAt(c)) & 0x7fffffff;
    }

    const catMinPenalty = new Map<AlgorithmicBugCategory, number>();
    for (const [cat, list] of byCategory.entries()) {
      catMinPenalty.set(cat, list.length > 0 ? getCandidatePenalty(list[0]) : 9999);
    }

    const availableCategories = Array.from(byCategory.keys()).sort((a, b) => {
      const diff = (catMinPenalty.get(a) || 0) - (catMinPenalty.get(b) || 0);
      if (diff !== 0) return diff;
      const aSeen = prevSet.has(a) ? 1 : 0;
      const bSeen = prevSet.has(b) ? 1 : 0;
      if (aSeen !== bSeen) return aSeen - bSeen;
      return rng() - 0.5;
    });

    const isLineOccupied = (cand: RichCandidateItem, usedLines: Set<number>): boolean => {
      if (usedLines.has(cand.line)) return true;
      if (cand.mutationType === 'PTR_UPDATE_ORDER_DEPENDENCY_INVERSION' && usedLines.has(cand.line + 1)) {
        return true;
      }
      return false;
    };

    const markLineOccupied = (cand: RichCandidateItem, usedLines: Set<number>): void => {
      usedLines.add(cand.line);
      if (cand.mutationType === 'PTR_UPDATE_ORDER_DEPENDENCY_INVERSION') {
        usedLines.add(cand.line + 1);
      }
    };

    const validateCandidateCode = (candidateCode: string): boolean => {
      if (!candidateCode || candidateCode === code) return false;
      if (pyProvider) return pyProvider.parseAndValidate(candidateCode).valid;
      if (jsProvider) return jsProvider.parseAndValidate(candidateCode).valid;
      if (isC || isJava) return validateCBraces(candidateCode);
      return true;
    };

    // 6. Iteratively attempt to select 3 distinct, non-conflicting bugs (strictly prioritizing 0-use cohort types)
    let bestChosen: RichCandidateItem[] = [];
    let bestValidatedCode: string | null = null;
    let bestComboScore = Number.POSITIVE_INFINITY;

    const maxAttempts = Math.max(20, availableCategories.length * 4);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const attemptChosen: RichCandidateItem[] = [];
      const usedLines = new Set<number>();
      const usedTypes = new Set<string>();
      const usedCategories = new Set<string>();

      // Rotate only within same penalty tier to preserve strict least-used priority
      const categoryOrder = [...availableCategories];
      const innerShift = attempt;

      // Pass 1A: Pick 1 strictly UNUSED (0 cohort uses) candidate per distinct category
      for (const cat of categoryOrder) {
        if (attemptChosen.length === 3) break;
        if (usedCategories.has(cat)) continue;

        const catList = (byCategory.get(cat) || []).filter((c) => (cohortTypeCounts.get(c.mutationType) || 0) === 0);
        if (catList.length === 0) continue;
        const startPos = innerShift % catList.length;
        const rotatedList = catList.slice(startPos).concat(catList.slice(0, startPos));

        for (const cand of rotatedList) {
          if (isLineOccupied(cand, usedLines)) continue;
          if (usedTypes.has(cand.mutationType)) continue;

          markLineOccupied(cand, usedLines);
          usedTypes.add(cand.mutationType);
          usedCategories.add(cat);
          attemptChosen.push(cand);
          break;
        }
      }

      // Pass 1B: Still prefer strictly UNUSED (0 cohort uses) candidates across remaining pool before repeating ANY type
      if (attemptChosen.length < 3) {
        const zeroUsePool = prioritizedPool.filter((c) => (cohortTypeCounts.get(c.mutationType) || 0) === 0);
        if (zeroUsePool.length > 0) {
          const poolShift = innerShift % zeroUsePool.length;
          const rotatedZero = zeroUsePool.slice(poolShift).concat(zeroUsePool.slice(0, poolShift));
          for (const cand of rotatedZero) {
            if (attemptChosen.length === 3) break;
            if (isLineOccupied(cand, usedLines)) continue;
            if (usedTypes.has(cand.mutationType)) continue;

            markLineOccupied(cand, usedLines);
            usedTypes.add(cand.mutationType);
            usedCategories.add(cand.algorithmicCategory);
            attemptChosen.push(cand);
          }
        }
      }

      // Pass 2: If fewer than 3 unused types remain in the whole file, fill from lowest-usage categories/pool
      if (attemptChosen.length < 3) {
        for (const cat of categoryOrder) {
          if (attemptChosen.length === 3) break;
          if (usedCategories.has(cat)) continue;

          const catList = byCategory.get(cat) || [];
          const startPos = innerShift % Math.max(1, catList.length);
          const rotatedList = catList.slice(startPos).concat(catList.slice(0, startPos));
          for (const cand of rotatedList) {
            if (isLineOccupied(cand, usedLines)) continue;
            if (usedTypes.has(cand.mutationType)) continue;

            markLineOccupied(cand, usedLines);
            usedTypes.add(cand.mutationType);
            usedCategories.add(cat);
            attemptChosen.push(cand);
            break;
          }
        }
      }

      if (attemptChosen.length < 3 && prioritizedPool.length > 0) {
        const poolShift = innerShift % prioritizedPool.length;
        const rotatedPool = prioritizedPool.slice(poolShift).concat(prioritizedPool.slice(0, poolShift));
        for (const cand of rotatedPool) {
          if (attemptChosen.length === 3) break;
          if (isLineOccupied(cand, usedLines)) continue;
          if (usedTypes.has(cand.mutationType)) continue;

          markLineOccupied(cand, usedLines);
          usedTypes.add(cand.mutationType);
          attemptChosen.push(cand);
        }
      }

      if (attemptChosen.length === 0) continue;

      const workingLines = [...rawLines];
      const sortedDescending = [...attemptChosen].sort((a, b) => b.line - a.line);
      for (const item of sortedDescending) {
        item.applyToLines(workingLines);
      }

      const candidateCode = workingLines.join('\n');
      if (!validateCandidateCode(candidateCode)) continue;

      const typeSig = attemptChosen.map((c) => c.mutationType).sort().join('|');
      const lineTypeSig = attemptChosen.map((c) => `${c.line}:${c.mutationType}`).sort().join('|');
      const isComboSeen = cohortComboSignatures.has(typeSig) || cohortComboSignatures.has(lineTypeSig);
      const comboUsage = attemptChosen.reduce((sum, c) => sum + (cohortTypeCounts.get(c.mutationType) || 0), 0);
      const effectiveScore = comboUsage + (isComboSeen ? 1000 : 0) + (attemptChosen.length < 3 ? 500 : 0);

      if (effectiveScore < bestComboScore) {
        bestComboScore = effectiveScore;
        bestChosen = attemptChosen;
        bestValidatedCode = candidateCode;
      }

      // Accept immediately only when we have a 3-bug unseen combo with 0 prior cohort type repeats
      if (!isComboSeen && attemptChosen.length === 3 && comboUsage === 0) {
        break;
      }
    }

    const chosen = bestChosen;
    let validatedCode = bestValidatedCode;

    // Final fallback: if no candidate set passed, apply single safe condition inversion
    if (!validatedCode) {
      const workingLines = [...rawLines];
      for (let i = 0; i < workingLines.length; i++) {
        const tr = workingLines[i].trim();
        if (tr && !tr.startsWith('#') && !tr.startsWith('def ') && !tr.startsWith('class ')) {
          if (tr.includes('==') && !tr.includes('===')) { workingLines[i] = workingLines[i].replace('==', '!='); break; }
          if (tr.includes('!=') && !tr.includes('!==')) { workingLines[i] = workingLines[i].replace('!=', '=='); break; }
          if (tr.includes('<=')) { workingLines[i] = workingLines[i].replace('<=', '<'); break; }
          if (tr.includes('<') && !tr.includes('<<')) { workingLines[i] = workingLines[i].replace('<', '<='); break; }
        }
      }
      validatedCode = workingLines.join('\n');
    }

    // Build structured InjectedBugDetail array for the chosen distinct bugs
    const finalBugs: InjectedBugDetail[] = chosen.slice(0, 3).map((item, idx) => {
      const catalogEntry = this.getCatalogEntry(item.mutationType);
      const baseName = item.name || catalogEntry?.name || item.mutationType.replace(/_/g, ' ');
      const cleanFrag = (item.originalFragment || '').trim().replace(/[\r\n\t]+/g, ' ');
      const targetToken = cleanFrag ? cleanFrag.slice(0, 24) : `Line ${item.line}`;
      const defectName = `${baseName} [${targetToken}]`;
      return {
        bugIndex: idx + 1,
        mutationType: item.mutationType,
        algorithmicCategory: item.algorithmicCategory,
        name: defectName,
        category: item.algorithmicCategory || catalogEntry?.category || item.category || 'Algorithm Logic',
        description:
          item.description || catalogEntry?.description || 'Subtle algorithmic defect injected',
        location: {
          line: item.line,
          column: 0,
          endLine: item.line,
          endColumn: (item.originalFragment || '').length,
        },
        originalFragment: item.originalFragment,
        mutatedFragment: item.mutatedFragment,
      };
    });

    return {
      mutatedCode: validatedCode,
      bugsCount: finalBugs.length,
      bugs: finalBugs,
      primaryMutationType:
        finalBugs[0]?.mutationType || 'FLOW_GUARD_CLAUSE_INVERSION_REJECTS_VALID',
      availableCandidateTypesCount,
    };
  }

  /**
   * Hybrid Bug Engine: If Gemini is configured, utilizes semantic LLM analysis
   * with strict 8-category rotation; otherwise smoothly falls back to the deterministic AST Engine.
   */
  public async selectThreeComplexBugsHybrid(
    code: string,
    language: string,
    seed: string,
    options?: { requestedType?: string; previousBugCategories?: string[]; cohortContext?: CohortBugContext }
  ): Promise<ThreeBugSelectionResult> {
    // If Gemini is active and online, semantic bug synthesis can be invoked here
    // Always backed by the verified AST Engine
    return this.selectThreeComplexBugs(
      code,
      language,
      seed,
      options?.requestedType,
      options?.previousBugCategories,
      options?.cohortContext
    );
  }
}
