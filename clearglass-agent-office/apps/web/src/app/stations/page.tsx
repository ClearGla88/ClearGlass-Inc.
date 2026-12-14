import { apiConfig } from "@/lib/office";
import { getSnapshot } from "@/lib/snapshot";
import { StationPanel, type Inventory } from "@/components/station-panel";
import { PageHeader } from "@/components/ui";

export default async function Stations({ searchParams }: { searchParams: Promise<{ station?: string | string[] }> }) {
  const { station } = await searchParams;
  const api = apiConfig();
  const { snap, live } = await getSnapshot();
  let data: Inventory | null = null;
  if (api && live) {
    try {
      const response = await fetch(`${api.url}/stations`, {
        headers: api.token ? { Authorization: `Bearer ${api.token}` } : {},
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) data = await response.json() as Inventory;
    } catch {
      // No invented station state when the API is unreachable.
    }
  }
  return <>
    <PageHeader kicker="Capability control plane" title="Stations" />
    {data ? <StationPanel initialStation={typeof station === "string" ? station : undefined} data={data} agents={snap.agents.map((a) => ({ id: a.id, name: a.name }))} />
      : <p role="status">Station state unknown. Connect the updated Agent Office API.</p>}
  </>;
}
