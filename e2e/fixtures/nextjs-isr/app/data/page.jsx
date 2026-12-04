export const dynamic = "force-dynamic";
// The fetch (data) cache: the response is reused for an hour whatever page asks. It calls its own route on the container's port.
export default async function Data() {
  const res = await fetch(`http://127.0.0.1:${process.env.PORT || 3000}/api/time`, { next: { revalidate: 3600 } });
  const { now } = await res.json();
  return <p id="data">fetched {now}</p>;
}
