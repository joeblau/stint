import { season } from "@stint/replay-core/catalog";

export default function Season() {
  return (
    <noscript>
      <h1>Stint · 2026 season</h1>
      <p>Enable JavaScript to explore the globe and watch replays.</p>
      <ol>{season.map(circuit => <li key={circuit.id}>{circuit.name} · {circuit.startDate}</li>)}</ol>
      <a href="/stint/mac">Download Stint for Mac</a>
    </noscript>
  );
}
