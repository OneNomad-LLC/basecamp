import { useEffect } from "react";
import { idPrefixes } from "@onenomad/schema/ids";
import { api, useLoad } from "../api.ts";
import { navigate } from "../router.tsx";
import { Shell } from "../shell.tsx";
import { ProblemNote, Skeleton } from "../ui.tsx";
import { BucketPage } from "./Bucket.tsx";
import { Database } from "./Database.tsx";
import { storePath } from "./storage-parts.tsx";

// /storage/:store is a database (`svc_...`) or a bucket (`bkt_...`): the id says which. The addresses a project used to have for them
// (/projects/:project/databases/:slug and /projects/:project/storage/:bucket) come here, by looking the name up.

export function StorePage({ storeRef }: { storeRef: string }) {
  return storeRef.startsWith(`${idPrefixes.bucket}_`) ? <BucketPage bucketRef={storeRef} /> : <Database serviceRef={storeRef} />;
}

/** Go to another address at once. */
export function Redirect({ to }: { to: string }) {
  useEffect(() => navigate(to, { replace: true }), [to]);
  return null;
}

/** An old project address of a database or a bucket: look it up by its name, then go to its account address. */
export function StoreRedirect({ kind, name }: { kind: "service" | "bucket"; name: string }) {
  const found = useLoad(async (signal) => (kind === "service" ? await api.storageServicesGet({ params: { service: name }, signal }) : await api.storageBucketsGet({ params: { bucket: name }, signal })).id, [kind, name]);
  useEffect(() => { if (found.data) navigate(storePath(found.data), { replace: true }); }, [found.data]);
  return (
    <Shell nav="Storage" title="Storage">
      {found.error ? <ProblemNote problem={found.error} /> : <Skeleton rows={2} />}
    </Shell>
  );
}
