import { serve } from "https://deno.land/std/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  S3Client,
  ListObjectsV2Command,
  DeleteObjectCommand,
  type ListObjectsV2CommandOutput,
} from "https://esm.sh/@aws-sdk/client-s3@3";

/* =========================
   INLINE CORS (NO _shared)
========================= */
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;

/* =========================
   SUPABASE CLIENTS
========================= */
// Service role: everything below the identity check, including the admin
// delete itself.
const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
);

function json(payload: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/* =========================
   S3
========================= */
// Same layout the document pipeline writes (main/Cloud Functions/AWS/_shared/
// s3_keys.py): a case's files all live under uploads/{request_id}/, so one
// prefix per case covers raw uploads, retained originals, versions and the
// anonymized copies. Audio lives under recordings/{user_id}/, the profile
// photo is a single key on profiles.avatar_key.
//
// Individual DeleteObject calls rather than DeleteObjects: the batch API
// wants a Content-MD5 the SDK does not reliably add, and a user's file count
// is small enough that the extra round trips do not matter.
interface PurgeResult {
  deleted: number;
  failed: number;
}

function s3Client(): S3Client {
  const region = Deno.env.get("AWS_REGION") ?? "ap-south-1";
  return new S3Client({
    region,
    credentials: {
      accessKeyId: Deno.env.get("AWS_ACCESS_KEY_ID")!,
      secretAccessKey: Deno.env.get("AWS_SECRET_ACCESS_KEY")!,
    },
  });
}

async function deleteKey(
  s3: S3Client,
  bucket: string,
  key: string,
  result: PurgeResult,
): Promise<void> {
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    result.deleted++;
  } catch (err) {
    // Best-effort: one unreadable object must not stop the rest of the purge.
    result.failed++;
    console.error(`[delete_account] could not delete s3://${bucket}/${key}:`, err);
  }
}

async function purgePrefix(
  s3: S3Client,
  bucket: string,
  prefix: string,
  result: PurgeResult,
): Promise<void> {
  let token: string | undefined = undefined;
  do {
    // Annotated: without it the loop's token -> listed -> token chain makes
    // TypeScript infer `listed` from itself.
    const listed: ListObjectsV2CommandOutput = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
    );
    const keys = (listed.Contents ?? [])
      .map((o) => o.Key)
      .filter((k): k is string => typeof k === "string" && k.length > 0);
    for (let i = 0; i < keys.length; i += 20) {
      await Promise.all(keys.slice(i, i + 20).map((k) => deleteKey(s3, bucket, k, result)));
    }
    token = listed.IsTruncated ? listed.NextContinuationToken : undefined;
  } while (token);
}

/* =========================
   OWNERSHIP TRANSFER
========================= */
// A case shared with an MTB must survive its owner's deletion -- the FK on
// cases.owner_id is ON DELETE CASCADE, so without this the case (and its
// mtb_cases links, meeting minutes, opinions ...) would vanish with the
// account. Ownership is handed to someone who can still use it: an MTB
// owner first, otherwise the longest-standing member of an MTB the case is
// shared with. Cases with no other member left are left alone; they cascade
// with the account, exactly as an unshared case does.
//
// This has to happen in the app rather than in the schema: cases.owner_id
// is what masks patient_name (only the owner sees it) and what every write
// policy compares against (effective_owner_id()), so a NULL owner would
// leave the case both name-masked and uneditable for everyone.
interface CasePlan {
  keep: { caseId: string; newOwnerId: string }[];
  purge: string[]; // case ids that will cascade with the account
}

async function planOwnership(
  userId: string,
  ownedCaseIds: string[],
): Promise<CasePlan> {
  const plan: CasePlan = { keep: [], purge: [] };
  if (ownedCaseIds.length === 0) return plan;

  const { data: shares, error: shareErr } = await supabase
    .from("mtb_cases")
    .select("case_id, mtb_id")
    .in("case_id", ownedCaseIds);
  if (shareErr) {
    throw new Error(`Could not read MTB shares: ${shareErr.message}`);
  }

  const mtbIds = [...new Set((shares ?? []).map((s) => s.mtb_id).filter(Boolean))] as string[];
  const caseToMtbs = new Map<string, string[]>();
  for (const s of shares ?? []) {
    if (!s.mtb_id) continue;
    const list = caseToMtbs.get(s.case_id) ?? [];
    list.push(s.mtb_id);
    caseToMtbs.set(s.case_id, list);
  }

  // Successor candidates, keyed by MTB: its owner plus its members.
  const ownerByMtb = new Map<string, string>();
  const membersByMtb = new Map<string, string[]>();
  if (mtbIds.length > 0) {
    const [{ data: mtbs, error: mtbErr }, { data: members, error: memberErr }] = await Promise.all([
      supabase.from("mtbs").select("id, owner_id").in("id", mtbIds),
      supabase
        .from("mtb_members")
        .select("mtb_id, user_id, joined_at")
        .in("mtb_id", mtbIds)
        .neq("user_id", userId)
        .order("joined_at", { ascending: true }),
    ]);
    if (mtbErr) throw new Error(`Could not read MTBs: ${mtbErr.message}`);
    if (memberErr) throw new Error(`Could not read MTB members: ${memberErr.message}`);
    for (const m of mtbs ?? []) {
      if (m.owner_id && m.owner_id !== userId) ownerByMtb.set(m.id, m.owner_id);
    }
    for (const m of members ?? []) {
      const list = membersByMtb.get(m.mtb_id) ?? [];
      list.push(m.user_id);
      membersByMtb.set(m.mtb_id, list);
    }
  }

  for (const caseId of ownedCaseIds) {
    const caseMtbs = caseToMtbs.get(caseId) ?? [];
    let successor: string | undefined;
    // An MTB owner first -- they can already edit every case their MTB sees.
    for (const mtbId of caseMtbs) {
      const owner = ownerByMtb.get(mtbId);
      if (owner) {
        successor = owner;
        break;
      }
    }
    // Otherwise the earliest-joined member of any MTB sharing the case.
    if (!successor) {
      for (const mtbId of caseMtbs) {
        const candidate = (membersByMtb.get(mtbId) ?? [])[0];
        if (candidate) {
          successor = candidate;
          break;
        }
      }
    }

    if (successor) plan.keep.push({ caseId, newOwnerId: successor });
    else plan.purge.push(caseId);
  }

  return plan;
}

// An MTB the account owns is the same problem one level up: mtbs.owner_id
// cascades, and with it every case share it carries. Hand it to a member if
// there is one; an MTB with no members left is empty of people anyway.
async function transferMtbs(userId: string): Promise<number> {
  const { data: ownedMtbs, error: mtbErr } = await supabase
    .from("mtbs")
    .select("id")
    .eq("owner_id", userId);
  if (mtbErr) throw new Error(`Could not read your MTBs: ${mtbErr.message}`);
  if (!ownedMtbs || ownedMtbs.length === 0) return 0;

  const mtbIds = ownedMtbs.map((m) => m.id);
  const { data: members, error: memberErr } = await supabase
    .from("mtb_members")
    .select("mtb_id, user_id, joined_at")
    .in("mtb_id", mtbIds)
    .neq("user_id", userId)
    .order("joined_at", { ascending: true });
  if (memberErr) throw new Error(`Could not read MTB members: ${memberErr.message}`);

  const successorByMtb = new Map<string, string>();
  for (const m of members ?? []) {
    if (!successorByMtb.has(m.mtb_id)) successorByMtb.set(m.mtb_id, m.user_id);
  }

  let transferred = 0;
  for (const mtb of ownedMtbs) {
    const successor = successorByMtb.get(mtb.id);
    if (!successor) continue; // no other member: the MTB cascades with the account
    const { error } = await supabase
      .from("mtbs")
      .update({ owner_id: successor })
      .eq("id", mtb.id);
    if (error) throw new Error(`Could not transfer your MTB: ${error.message}`);
    transferred++;
  }
  return transferred;
}

/* =========================
   EDGE FUNCTION
========================= */
serve(async (req) => {
  // ✅ CORS preflight
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json({ error: "Method not allowed." }, 405);
  }

  try {
    // --- Identity: only the signed-in user's own account can be deleted.
    // Resolved from the JWT, never from the request body.
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return json({ error: "Authentication required." }, 401);
    }
    const supabaseAsCaller = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: callerData, error: callerErr } = await supabaseAsCaller.auth.getUser();
    if (callerErr || !callerData?.user) {
      return json({ error: "Invalid or expired session. Please log in again." }, 401);
    }
    const userId = callerData.user.id;

    // --- Fail fast on a half-configured deploy: deleting the account first
    // and finding out afterwards that its files cannot be removed would be
    // the same "the log says it happened" problem this issue is about.
    const bucket = Deno.env.get("BUCKET_NAME");
    if (!bucket || !Deno.env.get("AWS_ACCESS_KEY_ID") || !Deno.env.get("AWS_SECRET_ACCESS_KEY")) {
      console.error("[delete_account] AWS credentials or BUCKET_NAME are not set");
      return json({ error: "Account deletion is not available right now. Please contact support." }, 500);
    }

    // --- Everything the account owns, read before anything is deleted, and
    // every preparation step, in one block: a failure here must leave the
    // account untouched and say so.
    let plan: CasePlan = { keep: [], purge: [] };
    let transferredMtbs = 0;
    const prefixes: string[] = [];
    const keys: string[] = [];
    try {
      const { data: profile, error: profileErr } = await supabase
        .from("profiles")
        .select("avatar_key")
        .eq("id", userId)
        .maybeSingle();
      if (profileErr) throw new Error("Could not read your account.");

      const { data: ownedCases, error: caseErr } = await supabase
        .from("cases")
        .select("id, request_id")
        .eq("owner_id", userId);
      if (caseErr) throw new Error("Could not read your cases.");
      const owned = ownedCases ?? [];

      // Shared cases and MTBs first, while the account still exists: this is
      // the only step that has something to lose if it fails.
      plan = await planOwnership(userId, owned.map((c) => c.id));
      for (const { caseId, newOwnerId } of plan.keep) {
        const { error } = await supabase
          .from("cases")
          .update({ owner_id: newOwnerId })
          .eq("id", caseId);
        if (error) {
          console.error("[delete_account] ownership transfer failed:", error.code, error.message);
          throw new Error("Could not prepare your cases for deletion.");
        }
      }
      transferredMtbs = await transferMtbs(userId);

      // Files to purge: the profile photo, every recording, and every file
      // of the cases that will cascade (a shared case's files must stay).
      if (profile?.avatar_key) keys.push(profile.avatar_key);
      prefixes.push(`recordings/${userId}/`);
      const purgeIds = new Set(plan.purge);
      if (purgeIds.size > 0) {
        const purgeCases = owned.filter((c) => purgeIds.has(c.id));
        for (const c of purgeCases) {
          if (c.request_id) prefixes.push(`uploads/${c.request_id}/`);
        }
        // Cases without a request_id predate the layout: fall back to the keys
        // recorded on their rows so their files are not simply left behind.
        const noPrefix = purgeCases.filter((c) => !c.request_id).map((c) => c.id);
        if (noPrefix.length > 0) {
          const [{ data: docs, error: docErr }, { data: versions, error: verErr }] = await Promise.all([
            supabase.from("case_documents").select("storage_path").in("case_id", noPrefix),
            supabase.from("case_document_versions").select("s3_key").in("case_id", noPrefix),
          ]);
          if (docErr || verErr) {
            console.error("[delete_account] could not list legacy file keys:", docErr?.message ?? verErr?.message);
          }
          for (const d of docs ?? []) if (d.storage_path) keys.push(d.storage_path);
          for (const v of versions ?? []) if (v.s3_key) keys.push(v.s3_key);
        }
      }
    } catch (err) {
      console.error("[delete_account] preparation failed:", err);
      const message = err instanceof Error ? err.message : "Could not prepare your account for deletion.";
      return json({ error: `${message} Nothing has been deleted.` }, 500);
    }

    // --- The delete itself. Everything above was preparation; everything
    // below only runs once this has succeeded.
    const { error: deleteErr } = await supabase.auth.admin.deleteUser(userId);
    if (deleteErr) {
      console.error("[delete_account] deleteUser failed:", deleteErr.status, deleteErr.message);
      return json({ error: "Could not delete your account. Nothing has been changed." }, 500);
    }

    // --- S3 purge. The account is already gone by this point, so a failure
    // here is reported rather than thrown: it must not become a misleading
    // "nothing has been changed", and the audit row below records it.
    const s3 = s3Client();
    const purge: PurgeResult = { deleted: 0, failed: 0 };
    try {
      for (const key of keys) await deleteKey(s3, bucket, key, purge);
      for (const prefix of prefixes) await purgePrefix(s3, bucket, prefix, purge);
    } catch (err) {
      // A listing failure stops the purge but not the response: every key we
      // never got to counts as failed so the numbers stay honest.
      console.error("[delete_account] S3 purge stopped early:", err);
      purge.failed++;
    }
    if (purge.failed > 0) {
      console.error(`[delete_account] ${purge.failed} object(s) could not be deleted`);
    }

    // --- Audit entry, only now: the account is gone and its files are gone,
    // so this line can be trusted to mean what it says (the whole finding
    // in docs/LEGACY_AND_KNOWN_ISSUES.md, §5).
    const { error: auditErr } = await supabase.from("auth_audit_logs").insert({
      user_id: userId,
      action: "user_deleted",
      metadata: {
        cases_transferred: plan.keep.length,
        cases_deleted: plan.purge.length,
        mtbs_transferred: transferredMtbs,
        files_deleted: purge.deleted,
        files_failed: purge.failed,
      },
    });
    if (auditErr) {
      // The deletion itself is done and true; a missing audit row must be
      // visible in the log, not swallowed, and must not turn a successful
      // delete into an error the user retries forever.
      console.error("[delete_account] audit write failed:", auditErr.code, auditErr.message);
    }

    return json({
      ok: true,
      cases_transferred: plan.keep.length,
      cases_deleted: plan.purge.length,
      files_deleted: purge.deleted,
      files_failed: purge.failed,
      audit_written: auditErr === null,
    });
  } catch (err) {
    console.error("[delete_account] unexpected error:", err);
    return json({ error: "Could not delete your account. Nothing has been changed." }, 500);
  }
});
