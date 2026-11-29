/* A multi-line header comment.
 * It's here to carry an apostrophe.
 */
const banner = `
a multi-line
template literal
`;

// don't lose count of the lines
export const exportedArrow = (): string => banner;

export const SCOPE_LABELS = ['code', 'docs'];
