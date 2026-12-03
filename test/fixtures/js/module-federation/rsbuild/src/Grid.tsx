export function Grid({ rows }: { rows: string[] }) {
  return <ul>{rows.map((r) => <li key={r}>{r}</li>)}</ul>;
}
