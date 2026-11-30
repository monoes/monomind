/**
 * Where a JavaScript or TypeScript module passes a name on as a value: an
 * argument, an object's member, an assigned or returned expression. A function
 * used this way has no call to show for it.
 */
import { type Language, type Node, Query, type Tree } from 'web-tree-sitter';

export interface ValueRecord {
  /** Source offset of the name. */
  at: number;
  name: string;
  /** Lines of the function of this file the name means; absent for an imported one. */
  declared?: [number, number];
  /** Lines of the innermost function symbol around; absent at module level. */
  within?: [number, number];
}

/** Each place a bare name is read for its value. A grammar skips those it lacks. */
const PATTERNS = [
  '(arguments (identifier) @v)',
  '(pair value: (identifier) @v)',
  '(object (shorthand_property_identifier) @v)',
  '(array (identifier) @v)',
  '(variable_declarator value: (identifier) @v)',
  '(assignment_expression right: (identifier) @v)',
  '(augmented_assignment_expression right: (identifier) @v)',
  '(return_statement (identifier) @v)',
  '(arrow_function body: (identifier) @v)',
  '(ternary_expression (identifier) @v)',
  '(binary_expression (identifier) @v)',
  '(unary_expression argument: (identifier) @v)',
  '(parenthesized_expression (identifier) @v)',
  '(spread_element (identifier) @v)',
  '(as_expression . (identifier) @v)',
  '(satisfies_expression . (identifier) @v)',
  '(non_null_expression (identifier) @v)',
  '(await_expression (identifier) @v)',
  '(yield_expression (identifier) @v)',
  '(sequence_expression (identifier) @v)',
  // `f.bind(this)`, `f.displayName`
  '(member_expression object: (identifier) @v)',
  '(assignment_pattern right: (identifier) @v)',
  '(required_parameter value: (identifier) @v)',
  '(optional_parameter value: (identifier) @v)',
  '(public_field_definition value: (identifier) @v)',
  '(template_substitution (identifier) @v)',
  '(jsx_expression (identifier) @v)',
  '(jsx_opening_element name: (identifier) @v)',
  '(jsx_self_closing_element name: (identifier) @v)',
];

const queries = new WeakMap<Language, Query | null>();

function queryFor(language: Language): Query | null {
  let query = queries.get(language);
  if (query === undefined) {
    const known = PATTERNS.filter((pattern) => {
      try {
        new Query(language, pattern).delete();
        return true;
      } catch {
        return false;
      }
    });
    query = known.length > 0 ? new Query(language, known.join('\n')) : null;
    queries.set(language, query);
  }
  return query;
}

/** A name read as a value, with its offset (asked of the tree only once). */
export interface Used {
  node: Node;
  at: number;
}

/** The names read as values, in source order, as a query yields its captures. */
export function valueNodes(tree: Tree): Used[] {
  const captures = queryFor(tree.language)?.captures(tree.rootNode) ?? [];
  return captures.map(({ node }) => ({ node, at: node.startIndex }));
}

/** `module.exports = f` and `module.exports = { f }` export a name rather than use it. */
export function exportedValues(assignment: Node): Node[] {
  const left = assignment.childForFieldName('left')?.text ?? '';
  const right = assignment.childForFieldName('right');
  if (!right || !/^(module\.exports|exports)(\.|$)/.test(left)) return [];
  if (right.type !== 'object') return [right];
  return right.namedChildren.flatMap((member) => {
    const value = member?.type === 'pair' ? member.childForFieldName('value') : member;
    return value ? [value] : [];
  });
}
