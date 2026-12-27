import { circuits } from "@stint/replay-core/catalog";
import { notFound } from "next/navigation";

type PageProps = { params: Promise<{ year: string; circuit: string }> };
export const dynamicParams = true;

export function generateStaticParams() {
  return circuits.map(({ id }) => ({ year: "2026", circuit: id }));
}

async function findCircuit(props: PageProps) {
  const { year, circuit } = await props.params;
  const track = /^\d{4}$/.test(year) && +year >= 1950 && +year <= 2100 && circuits.find(c => c.id === circuit);
  if (!track) notFound();
  return track;
}

export async function generateMetadata(props: PageProps) {
  const track = await findCircuit(props);
  const { year } = await props.params;
  return { title: `${track.title} ${year} · Race Replay`, description: `Watch the field at ${track.subtitle}. Select a driver to follow every lap.` };
}

export default async function Race(props: PageProps) {
  const track = await findCircuit(props);
  return <noscript>Enable JavaScript to replay the race at {track.subtitle}.</noscript>;
}
