export interface Card { title: string; columns: string[]; rows: { label: string; values: string[] }[] }

export function CompareCard({ card }: { card: Card }) {
  return (
    <div className="cc-card">
      <div className="cc-card-title">{card.title}</div>
      <table>
        <thead><tr><th />{card.columns.map((c) => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>
          {card.rows.slice(0, 8).map((r) => (
            <tr key={r.label}><th scope="row">{r.label}</th>{card.columns.map((_, i) => <td key={i}>{r.values[i] ?? "-"}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
