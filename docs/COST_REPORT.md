# vmtb cost report

**Date:** 15 December 2026 (revision of the 8 December 2026 report, reworked after review)
**Scope:** the live deployment recorded in `docs/CLOUD_INVENTORY.md`, priced at published list rates as of this date.
**Requested assumption:** document figures are for a **10-page report**, meeting figures are for a **1-hour meeting**.
**Currency:** every figure below is in INR. Conversion used: **1 USD = 92.19 INR** (ECB reference rate for 14 December 2026, read 15 December 2026). Provider prices are published in USD, so Appendix A lists the USD rate, the INR conversion, the exact URL and the date each price was read.
**Tax:** all AWS and GCP figures are **pre-GST**. Where a total is given, 18% GST is shown as its own line next to it. The Gupshup WhatsApp rate already includes GST.

---

## What changed in this revision

| Review point | What changed |
|---|---|
| 1. Singapore prices for `stt-service` | `stt-service` and `paddle-ocr-job` both run in `asia-southeast1`, which Cloud Run prices at **Tier 2**. The L4 rate there is **$0.00022404/s (₹74.4/hr)**, not the Mumbai $0.0001867/s used before. The instance total is **₹115.8/hr, not ₹97/hr**. The `docs/GPU_ACCESS_MUMBAI.md` price table is no longer used anywhere in this report. |
| 2. Hidden meeting costs | New subsection in section 3 with measurements taken on 15 Dec 2026: GPU cold start at every meeting start (6.8 to 9.9 s, billed), a measured **6.5 minute idle tail after each meeting** (₹12 to ₹13 per GPU instance), and a tested warmer ping. The warmer ping did **not** start a second GPU: it returned HTTP 429 twice, because the regional L4 quota is 1. |
| 3. Static IP and disk type | Static IP reconfirmed at **$0.005/hr whether the VM is running or stopped**, with Google's own wording quoted. The boot disk is **pd-standard, 20 GB**, and the first 30 GB of standard persistent disk is free, so the disk line is **₹0 today**, not ₹74. |
| 4. Lambda memory and run times from CloudWatch | **Could not be done: there is no AWS console or CLI access from this environment.** The figures stay marked as assumptions, and section "What we could not check" lists the exact metrics and commands needed to replace them. |
| 5. The limit of 5 | Corrected: the cap applies **only to the Regenerate button**. Ordinary saves and retries have no limit, and every one of them re-runs extract plus summarise and **re-reads every document in the case**. |
| 6. Arithmetic | Recomputed: fixed costs **₹790 to ₹910/month** (was ₹430 to ₹450), 1-hour meeting **₹147 to ₹157** (was ₹115 to ₹130), 4-person row **₹455 to ₹503** (was ₹410 to ₹435), and the idle GPU burns **₹2,778 a day**, not ₹700. |
| 7. Missing costs | Added: 18% GST as a separate line (with official AWS and Google sources), image storage on AWS (ECR) and GCP (Artifact Registry, measured live at 35 GB), Supabase free-plan risks, and Android costs (Google Play US$25 one-time, Expo build quota). |
| 8. Small errors | Lambda's free tier moved out of the "GCP free tiers" row; "uploads bucket" corrected to the `uploads/` prefix of `vmtb-bedrock-qwen-bucket-v2`; "continuation loops" corrected to **retries** (chunking above 40 OCR entities, `max_retries=2`); model IDs shown as **Lambda environment settings** (`TEXT_MODEL_ID`, `VISION_MODEL_ID`), not hardcoded values. |
| 9. Links, dates, live checks | Every price now carries its URL and read date in Appendix A, and the section "What was checked live and how" lists the exact commands and measurements behind every live claim. |

---

## Answers at a glance

| # | Question | Answer |
|---|---|---|
| 1 | What does it cost if a report is summarised? | **about ₹4** for 10 pages (range ₹3 to ₹6), ₹4.70 with GST |
| 2 | What does it cost if a report is anonymized? | **about ₹6** for 10 pages (range ₹5 to ₹7), ₹7.10 with GST |
| 3 | What does a 1-hour meeting cost? | **about ₹150** (range ₹147 to ₹157) pre-GST for one participant, about ₹177 with GST. Roughly 85% of it is the transcription GPU, including its measured idle tail |
| 4 | Does cost vary for one member vs multiple? | **Yes, close to linear up to 3 participants.** Each participant who sends audio needs its own GPU instance. Note: the regional L4 quota is currently 1, so only one instance can exist today (see section 4) |
| 5 | What other parameters does cost depend on? | Page count, number of saves and retries (uncapped), image resolution, meeting duration, unmuted participants, video vs audio, idle timers, cloud region and pricing tier |
| 6 | Are there other charges? | Yes: **₹790 to ₹910 per month of fixed charges** pre-GST (₹915 to ₹1,055 with GST), plus WhatsApp OTP at ₹0.17 per message and video egress at ₹11.1 per GiB |

A normal document upload runs both branches (summarise and anonymize) together, so budget **about ₹10 per 10-page document, ₹11.80 with GST**, not ₹4 or ₹6 alone.

---

## Where everything runs

Two pipelines that share nothing except one S3 bucket. Every GCP resource below lives in the **`vmtb-new`** project (the old `vmtb` project is not used anymore and our account no longer has access to it). Verified live via `gcloud` on 15 December 2026; the exact commands are in "What was checked live and how".

| Component | Cloud | Region | Spec | How it bills |
|---|---|---|---|---|
| `VMTB-EXTRACT-SUMMARIZE-V2` (summarise) | AWS Lambda | ap-south-1 | 1024 MB assumed, runs ~2 to 3 min per document | GB-seconds + requests |
| `VMTB-OCR2ANO-V2` (anonymize LLM step) | AWS Lambda | ap-south-1 | 2048 MB assumed, runs ~1 min per document | GB-seconds + requests |
| `ConvertPdf2Png` | AWS Lambda | ap-south-1 | 1024 MB assumed, ~20 s per document | GB-seconds + requests |
| Trigger, apply-redaction, misc Lambdas | AWS Lambda | ap-south-1 | short invocations | GB-seconds + requests |
| Lambda container images | AWS ECR | ap-south-1 | 4 active repos: `convert-doc2png-v2`, `extract-summarize-v2`, `ocr2ano`, `apply-redaction-changes` | $0.10 per GB-month (size not readable without AWS access) |
| Document storage | AWS S3 | ap-south-1 | one bucket, `vmtb-bedrock-qwen-bucket-v2`; `uploads/` is a key prefix inside it, not a separate bucket | storage + PUT/GET |
| `paddle-ocr-job` (OCR) | GCP Cloud Run Job | `vmtb-new`, asia-southeast1 (Singapore) | 8 vCPU, 32 GiB, 1× NVIDIA L4 (zonal redundancy disabled), 600 s task timeout; observed 58 to 80 s per run | GPU-seconds + vCPU/GiB-seconds |
| `trigger-ocr-service` (starts the OCR job) | GCP Cloud Run | `vmtb-new`, asia-south1 (Mumbai) | 1 vCPU, 512 MiB, scale-to-zero (min 0, max 20) | per-second while handling a request |
| `stt-service` (speech to text) | GCP Cloud Run | asia-southeast1 (Singapore) | 4 vCPU, 16 GiB, 1× NVIDIA L4, concurrency 1, min 0 / max 3, CPU always allocated (instance-based billing) | per-second while an instance is up |
| `opus-transcriber-proxy` | GCP Cloud Run | asia-southeast1 | 1 vCPU, 512 MiB, max 10, CPU throttled (request-based billing) | per-second while a session is in flight |
| `transcript-worker` | GCP Cloud Run | asia-southeast1 | 1 vCPU, 512 MiB, CPU throttled | per-second while handling the job |
| `jitsi-activation-backend` | GCP Cloud Run | asia-southeast1 | 1 vCPU, 512 MiB, max 3, CPU throttled | per-second while handling a request |
| `jitsi-vm` (Jitsi Meet, JVB, Prosody) | GCP Compute Engine | asia-south1-c | e2-medium (2 vCPU, 4 GiB), 20 GB pd-standard boot disk, scales to zero | per-hour while running |
| `jitsi-static-ip` | GCP VPC | asia-south1 | reserved, attached to the VM | **$0.005/hr whether the VM is running or stopped** (₹336/month) |
| Container images | GCP Artifact Registry | asia-southeast1 + asia-south1 | 3 repos, **35 GB measured live** | ~$0.10 per GB-month (₹323/month) |
| Minutes of meeting | Vertex AI | global | `gemini-3.1-flash-lite` | per token |
| OTP messages | Gupshup (WhatsApp) | third party | per message | per message |
| Main app / meeting loader | Render / Vercel | third party | Hobby tiers | plan price |

The Bedrock models used by the document pipeline are `qwen.qwen3-vl-235b-a22b` (vision, extraction and visual PII) and `qwen.qwen3-235b-a22b-2507-v1:0` (text, summary and text PII), both called in `ap-south-1`. They are **Lambda environment settings now, not hardcoded values**: each function reads `TEXT_MODEL_ID` and `VISION_MODEL_ID` from `os.environ` with no default, so the model is whatever the deployed Lambda configuration says, and changing it changes the bill directly.

---

## What was checked live and how

Everything below was run on **15 December 2026** against the real project. Prices were **not** checked live in the console (no billing access); they were read from the vendor pricing pages listed in Appendix A.

**GCP resources (gcloud, project `vmtb-new`):**

```bash
gcloud run services describe stt-service --region asia-southeast1
gcloud run jobs describe paddle-ocr-job --region asia-southeast1
gcloud run services describe opus-transcriber-proxy --region asia-southeast1
gcloud compute instances describe jitsi-vm --zone asia-south1-c
gcloud compute disks describe jitsi-vm --zone asia-south1-c          # pd-standard, 20 GB
gcloud compute addresses describe jitsi-static-ip --region asia-south1  # IN_USE, 8.234.89.39, attached to the stopped VM
gcloud compute regions describe asia-southeast1                     # NVIDIA_L4_GPUS quota: limit 1
gcloud artifacts repositories describe vmtb-services --location=asia-southeast1   # 26,727.925 MB
gcloud artifacts repositories describe paddle-ocr --location=asia-southeast1      # 8,234.520 MB
gcloud artifacts repositories describe paddle-ocr --location=asia-south1          # 81.751 MB
gcloud storage buckets list && gcloud storage du --summarize gs://vmtb-transcripts  # 27,302 bytes
gcloud secrets list                                                     # 7 secrets
gcloud billing accounts list                                            # returns nothing: no billing access
```

**Live measurement 1, cold start and idle tail.** Sent one authenticated `GET /ready` to `stt-service` from scale-to-zero, then watched Cloud Logging and the Cloud Monitoring API (`run.googleapis.com/container/instance_count` and `run.googleapis.com/container/billable_instance_time`):

* first instance started `12:52:54.715`, application ready `12:53:04.27`, request served `12:53:04.30`, time to first byte **9.89 s**
* instance still present at `12:58`, gone from `12:59` → **about 6.5 minutes billed after a single millisecond-long request**
* `billable_instance_time` over the window: **361.6 s total** for two instances, matching a ~6 minute tail each
* second cold start: started `13:05:41.683`, served `13:05:48.20`, time to first byte **6.76 s**, same ~6.5 minute tail

**Live measurement 2, the warmer ping and a second GPU.** Opened a real transcription WebSocket (the same `/client/ws/speech` endpoint the proxy uses, which answered with the normal `info` handshake), held it open, and then sent the warmer's `GET /ready`:

* run 1: WebSocket connected, `/ready` returned **HTTP 429 Too Many Requests** at +33 s, no "Starting new instance" entry in Cloud Logging, `instance_count` stayed at 1
* run 2: same result, **HTTP 429** at +28 s, no new instance
* `gcloud compute regions describe asia-southeast1` shows **`NVIDIA_L4_GPUS: limit=1`**, and the 90-day `instance_count` maximum for `stt-service` is **1**

**AWS.** Nothing was checked live: there is no AWS CLI, no credentials and no console access from this environment. Every AWS number in this report is a published list price from Appendix A, and the Lambda memory and duration figures remain assumptions (see "What we could not check").

---

## 1. Cost to summarise a 10-page report

### What actually happens

The browser uploads the PDF to S3 through a presigned URL. A trigger Lambda fires `ConvertPdf2Png`, which renders every page at 2× zoom (about 1191×1684 px for an A4 page) and writes `page_N.png` back to S3. Then `VMTB-EXTRACT-SUMMARIZE-V2` runs: it walks the pages one at a time (`BATCH_SIZE = 1`, so there is no batching discount), shrinks each page to fit inside 800×800, and sends it to the vision model with the OCR prompt. When all pages are extracted, it makes a single text-model call with the summary prompt and forces the answer into a JSON schema.

### Cost per page (expected case)

| Line | Tokens | Rate | Cost |
|---|---|---|---|
| Page image (A4 thumb fits to ~566×800, roughly 32 px per image token) | 450 | ₹57.16 per million | ₹0.026 |
| OCR prompt (`prompts/ocr_prompt.txt`) | 350 | ₹57.16 per million | ₹0.020 |
| Model output (full-page structured text, `maxTokens` 4096) | 1,000 | ₹288.55 per million | ₹0.289 |
| **Per page** | | | **₹0.34** |
| **× 10 pages** | | | **₹3.36** |

### Summary call (one per document)

| Line | Tokens | Rate | Cost |
|---|---|---|---|
| Summary prompt (`prompts/summary_prompt.txt`) | 1,000 | ₹23.97 per million | ₹0.024 |
| Extracted text from 10 pages | 10,000 | ₹23.97 per million | ₹0.240 |
| Summary JSON output | 1,200 | ₹95.88 per million | ₹0.115 |
| **Total** | | | **₹0.38** |

### Compute and storage

| Line | Assumption | Cost |
|---|---|---|
| `VMTB-EXTRACT-SUMMARIZE-V2` Lambda | 1024 MB × ~150 s | ₹0.24 |
| `ConvertPdf2Png` Lambda | 1024 MB × ~20 s | ₹0.03 |
| Lambda requests | ~20 invocations | under ₹0.01 |
| S3 PUT/GET + a few MB of page images | 11 objects | under ₹0.05 |

### Total

**About ₹4 per 10-page report.** Range ₹3 to ₹6. **With 18% GST: about ₹4.70.** The spread comes from two things: how text-heavy the pages are (output tokens are the expensive side at ₹289 per million), and how the vision model tokenises the image. Our own image-token estimate carries real uncertainty, up to about 1,280 tokens per image on some hosted versions of this model, which alone can move the number by ₹1 to ₹2.

At low monthly volume the AWS Lambda free tier (1 million requests plus 400,000 GB-seconds per month) absorbs the compute lines completely, so the marginal cost of one more report is essentially the Bedrock calls.

---

## 2. Cost to anonymize a 10-page report

### What actually happens

Same PDF-to-PNG conversion, shared with the summarise branch. Then `paddle-ocr-job`, a Cloud Run Job running PaddleOCR on an L4 GPU in `asia-southeast1`, OCRs every page, writes the text and line boxes to S3, and calls the `VMTB-OCR2ANO-V2` Lambda. The job is started by `trigger-ocr-service` in `asia-south1`. That Lambda makes two LLM passes per page: a text pass over the numbered OCR lines to flag PII, and a vision pass over the page image resized to 1600 px on the long edge to flag logos, handwriting, stamps and similar non-text identifiers. When the owner approves the redaction, `VMTB-APPLY-REDACTION-CHANGES-V2` rewrites the images. That last step has no LLM call in it.

### OCR job (measured)

Read from the live job definition and its execution history: 8 vCPU, 32 GiB, 1× NVIDIA L4 with zonal redundancy disabled, 600 s task timeout, no retries. The last three executions took 58, 65 and 80 seconds end to end. **This job runs in Singapore, so Cloud Run Tier 2 rates apply to its CPU and RAM, and the Singapore L4 rate applies to its GPU.** The earlier version of this report used Mumbai Tier 1 rates and a Mumbai GPU price from `docs/GPU_ACCESS_MUMBAI.md`; both were wrong for this job.

| Line | Basis | Cost |
|---|---|---|
| GPU | 1× L4 × ₹0.02066/s × 65 s | ₹1.34 |
| CPU | 8 vCPU × ₹0.00199/vCPU-s × 65 s | ₹1.04 |
| Memory | 32 GiB × ₹0.000221/GiB-s × 65 s | ₹0.46 |
| **Subtotal** | | **₹2.8** (at 58 s: ₹2.5, at 80 s: ₹3.5) |

### LLM passes per page (expected case)

| Pass | Input tokens | Output tokens | Cost per page |
|---|---|---|---|
| Text PII (Qwen3-235B text: 250 prompt + 800 OCR lines) | 1,050 | 300 | ₹0.054 |
| Vision PII (Qwen3-VL: 1600 px page is ~1131×1600, about 1,770 image tokens, plus 550 prompt) | 2,320 | 400 | ₹0.248 |
| **Per page** | | | **₹0.30** |
| **× 10 pages** | | | **₹3.02** |

### Compute and storage

| Line | Assumption | Cost |
|---|---|---|
| `VMTB-OCR2ANO-V2` Lambda | 2048 MB × ~60 s | ₹0.19 |
| `VMTB-APPLY-REDACTION-CHANGES-V2` (on approval) | 1024 MB × ~15 s, no LLM | ₹0.03 |
| S3 reads and redacted-image writes | | under ₹0.05 |

### Total

**About ₹6 per 10-page report.** Range ₹5 to ₹7. **With 18% GST: about ₹7.10.** The OCR job figure is measured from real executions; the remaining spread comes from how text-heavy the pages are.

### Both branches together

A normal save fires summarise and anonymize concurrently on the same upload:

| Scenario | Cost |
|---|---|
| Summarise only (10 pages) | ₹4 (₹3 to ₹6) |
| Anonymize only (10 pages) | ₹6 (₹5 to ₹7) |
| **Normal upload, both branches** | **₹10** (₹8 to ₹13), **₹11.80 with GST** |

### Who pays for re-runs (corrected)

**The limit of 5 is only the Regenerate button.** The `start_regeneration` RPC raises `REGENERATION_LIMIT` at 5 (`main/supabase/migrations/20260918_case_pipeline_runs.sql`, L486-488), and a database CHECK constraint caps `summary_regeneration_count` at 5 (`20260915_case_verification_and_regeneration.sql`, L35-36). That counter is incremented only by the owner-facing "Regenerate Summary" action.

Ordinary edits and retries do not touch that counter:

* every save goes through `commit_case_edits`, which has no cap at all. Each save creates a new pipeline run with `kind='edit'`, re-runs extract plus summarise, and **re-reads the whole case**, because the Lambda lists every live document from S3 on each run (`list_documents_from_s3` in `VMTB-EXTRACT-SUMMARIZE-V2/lambda_function.py` L893, `document_listing.py` L49-90).
* `retry_case_run` is also unlimited and is not counted against the cap (`20260918_case_pipeline_runs.sql`, L549-583).

So the real exposure is not five regenerations, it is any number of saves and retries. A 10-page document saved ten times costs about ₹40 on the summarise side instead of ₹4, plus whatever the anonymize branch repeats.

---

## 3. Cost of a 1-hour meeting

### What actually happens

`jitsi-activation-backend` starts `jitsi-vm` on demand. The JVB on the VM opens one transcription WebSocket to `opus-transcriber-proxy` for the meeting. The proxy decodes the participant-tagged Opus audio and opens **one STT connection per participant**. `stt-service` runs each of those on its own GPU instance because it is deployed with concurrency 1. When the meeting ends, `transcript-worker` uploads the transcript to GCS and calls Gemini Flash-Lite to generate the minutes, then asks the backend to stop the VM.

### Hidden meeting costs (measured on 15 December 2026)

These are the items the 8 December report missed. Each one was measured against the live service, not estimated.

| Hidden item | What was measured | Cost |
|---|---|---|
| **GPU wakes at every meeting start** | From scale-to-zero to first byte took **9.89 s** in one test and **6.76 s** in another (Cloud Logging instance-start timestamps to request-served timestamps). Google bills "the entire duration of the instance lifecycle", so startup time is billed too. | about **₹0.3 per wake**, plus 7 to 10 s of latency before the first transcription arrives |
| **GPU idle tail after a meeting** | After the last request the instance stayed up about **6.5 minutes** in both tests: `instance_count` was 1 through `12:58` and 0 from `12:59`, and `billable_instance_time` recorded **361.6 s** for two such tests. | **₹12 to ₹13 per GPU instance, per meeting end** (₹36 to ₹39 for a 3-instance meeting) |
| **Proxy warmer ping keeping a second GPU running** | Held a real transcription WebSocket open, then sent the warmer's `GET /ready` (the proxy pings it every 120 s while a session is open). Both runs returned **HTTP 429**, no new instance appeared in Cloud Logging, and `instance_count` stayed at 1. The regional quota is `NVIDIA_L4_GPUS: limit=1`, and the 90-day maximum `instance_count` for `stt-service` is 1. | **No second GPU cost today**: the ping fails instead of starting an instance. The side effect is capacity, not cost (see section 4). The warmer only runs while a session is open, so it does not keep an instance alive after the meeting. |
| **Reconnects during silence** | `stt-service` closes a silent WebSocket after 300 s (`STT_IDLE_TIMEOUT_SECONDS=300`), and the proxy reconnects up to 8 times with backoff. | billed as session time; it extends the instance lifetime but does not add a new one |

Adding the idle tail alone moves a single-participant meeting from the old ₹100 GPU line to about **₹128**.

### Cost of a 1-hour meeting, one participant

| Component | Spec and duration | Rate | Cost |
|---|---|---|---|
| `stt-service` GPU instance | up for the whole session plus the measured ~6.5 min scale-down tail and ~10 s cold start (about 67 min billable) | GPU ₹74.4/hr, CPU ₹28.7/hr, RAM ₹12.7/hr, **₹115.8/hr total** (Singapore Tier 2) | **₹128** |
| `jitsi-vm` | e2-medium, meeting + idle guard (10 min) + up to one 30-min scheduler tick | ₹3.71/hr | ₹4 to ₹7 |
| `opus-transcriber-proxy` | 1 vCPU / 512 MiB, session held open | ₹11.7/hr while active | ₹12 to ₹14 |
| `transcript-worker` | a few minutes at the end of the meeting | | ₹0.5 to ₹1 |
| Minutes of meeting (Gemini 3.1 Flash-Lite) | ~13,000 input tokens, ~2,000 output | ₹23.05/M in, ₹138.29/M out | ₹0.6 |
| `jitsi-activation-backend` | start, stop and reap calls | | ₹0.1 to ₹0.3 |
| Internet egress (audio only) | under 0.5 GiB (first 1 GiB each month is free) | ₹11.1 per GiB | ₹1 to ₹3 |
| Supabase, GCS, Pub/Sub, Cloud Scheduler | | | under ₹1 |
| **Subtotal (pre-GST)** | | | **₹147 to ₹157** |
| **18% GST on the GCP lines** | | | ₹26 to ₹28 |
| **Total with GST** | | | **₹173 to ₹185** |

**Answer: about ₹150 for a 1-hour meeting with one participant (₹177 with GST).** The transcription GPU alone is ₹128 of that, so it is about 85% of the bill.

If transcription is switched off for a meeting, the GPU, proxy and worker lines disappear entirely and only the VM bills: ₹4 to ₹7 for the hour.

---

## 4. Does cost vary for one member vs multiple?

**Yes, and it scales almost linearly up to a cap.** The mechanism is in the proxy code: participants in one meeting share a single JVB-to-proxy WebSocket, but the proxy creates one outgoing connection per participant tag, each with its own decoder and its own STT socket. `stt-service` is deployed with concurrency 1, so each concurrent STT socket needs its own instance, and `maxScale` caps the fleet at three. A participant who never sends audio does not open a connection until they speak, so a mostly muted audience is cheaper than a talkative one.

**Important capacity finding from 15 December 2026.** The regional GPU quota is `NVIDIA_L4_GPUS: limit=1` in `asia-southeast1`, and the 90-day `instance_count` maximum for `stt-service` is 1. In practice the fleet has never run more than one GPU instance, and a warmer-style request that would need a second instance gets HTTP 429. The table below is what the meeting costs **if the quota is raised to match `maxScale: 3`**; at today's quota of 1, only one participant stream can be transcribed at a time and the GPU column stops at ₹128.

### Per-hour cost by participant count (video on, 720p, transcription on, pre-GST)

| Participants sending audio | GPU instances | GPU cost (includes each instance's idle tail) | Other services | Video egress | **Total per hour** |
|---|---|---|---|---|---|
| 1 | 1 | ₹128 | ₹18 to ₹24 | ₹1 to ₹3 | **₹147 to ₹155** |
| 2 | 2 | ₹257 | ₹19 to ₹26 | ~₹15 | **₹291 to ₹298** |
| 3 | 3 | ₹385 | ₹20 to ₹28 | ~₹45 | **₹450 to ₹458** |
| 4 or more | 3 (capped) | ₹385 | ₹20 to ₹28 | ₹50 to ₹90 | **₹455 to ₹503** |

Egress grows with N(N−1) because the VM relays every stream to every other participant. A 720p stream is roughly 675 MB per hour, so four participants with video move about 8 GiB out of GCP, which is ₹50 to ₹90 on its own. Audio-only meetings barely register:

| Participants | Audio only egress | Video 720p egress |
|---|---|---|
| 1 | under ₹2 | ₹1 to ₹3 |
| 2 | ₹2 to ₹4 | ~₹15 |
| 3 | ₹3 to ₹6 | ~₹45 |
| 4 | ₹4 to ₹8 | ₹50 to ₹90 |

Three things to be aware of beyond the raw numbers:

- **Four or more simultaneous speakers is a capacity limit, not just a cost cap.** With `maxScale 3`, concurrency 1, and a regional quota of 1 today, a second STT socket has nowhere to land until the quota is raised and an instance frees up. The cost stops growing but transcription for the extra speakers fails or degrades.
- **Every extra instance adds its own idle tail.** Each GPU instance bills for about 6.5 minutes after its last audio, so a 3-instance meeting carries ₹36 to ₹39 of tail that a single-instance meeting does not.
- **The fixed lines do not grow with participants.** The VM, the activation backend and most of the storage and database cost are the same whether one person or five are on the call. What grows is GPU instances and egress.

---

## 5. Other parameters cost depends on

### Document pipeline

1. **Page count.** The dominant parameter. Every page costs one vision call to summarise, and one text-PII plus one vision-PII call to anonymize. Everything scales linearly with pages.
2. **Text density per page.** Output tokens are the expensive side, ₹289 per million on the vision model against ₹57 for input. A page full of lab results costs noticeably more than a mostly blank referral letter.
3. **Image resolution.** Summarise thumbs are capped at 800×800, the vision PII pass uses 1600 px on the long edge. Image tokens scale with pixel area, so these two constants are doing real work in the bill.
4. **Saves and retries, which are uncapped.** Each owner save re-triggers extract plus summarise and re-reads the whole case; the cap of 5 belongs only to the Regenerate button. Ten saves on a 10-page report cost about ₹40 on the summarise side instead of ₹4.
5. **Whether both branches run.** They normally fire together on one upload, so quoting either ₹4 or ₹6 alone understates a real save.
6. **Retries.** Dense pages make the anonymize Lambda chunk its text (pages with more than 40 OCR entities are split, 30 entities per chunk) and retry: every text call and every vision call runs with `max_retries=2` and no backoff. These are retries, not continuation-token loops; continuation tokens appear only in S3 list and delete pagination. A page that fails twice roughly doubles or triples its own LLM line.
7. **Region, pricing tier and model choice.** Bedrock prices differ between `ap-south-1` and `us-east-1`, and Cloud Run prices differ between Singapore (Tier 2) and Mumbai (Tier 1): the same L4 GPU is $0.00022404/s in Singapore against $0.0001867/s in Mumbai. The model IDs are Lambda environment settings (`TEXT_MODEL_ID`, `VISION_MODEL_ID`), so swapping a model is a config change that moves the bill directly.

### Meeting pipeline

1. **Duration.** Everything on the GCP side bills per second, so the hour in the question is the multiplier, plus a fixed ~6.5 minute idle tail per GPU instance at the end.
2. **Number of participants who actually send audio.** One GPU instance each, capped at 3 by config and at 1 today by regional quota, as covered above.
3. **Video vs audio.** This is the second-largest lever after the GPU. Video four-person meetings move 8 GiB an hour; audio-only moves almost nothing.
4. **Cold starts.** Each GPU instance takes a measured 6.8 to 9.9 seconds to become ready and that time is billed. The proxy deliberately staggers new participant connections to avoid a cold-start stampede, which adds a little latency but does not change cost much.

---

## 6. Other charges

### Fixed monthly charges (billed whether or not anything is used)

Rates and links are in Appendix A. All figures pre-GST.

| Item | Rate | Per month |
|---|---|---|
| Reserved static IP `jitsi-static-ip` | $0.005/hr; Google counts it as in use **whether the VM is running or stopped** while it stays attached | **₹336** |
| `jitsi-vm` boot disk (20 GB, pd-standard) | first 30 GB of standard persistent disk is free, then $0.048 per GB-month | **₹0** (we are inside the free allowance) |
| GCP Artifact Registry images (35 GB measured) | ~$0.10 per GB-month after the first 0.5 GB free | **₹323** |
| AWS ECR images (4 active repos in ap-south-1) | $0.10 per GB-month; size not readable without AWS access | **₹18 to ₹74** (estimate) |
| Secret Manager (7 secrets) | free within the included allowance, then $0.06 per GB-month; our secrets are a few KB each | under ₹5 |
| Cloud Logging | first 50 GiB per project per month free, then $0.50 per GiB | ₹0 to ₹20 |
| S3 storage (originals, page PNGs, redacted output) | $0.025 per GB-month | ₹5 to ₹50 |
| GCS `vmtb-transcripts` (27 KB measured) | $0.02 per GB-month | under ₹1 |
| Supabase | free tier | ₹0 (risks below) |
| Render (main app) | Hobby tier | ₹0 |
| Vercel (meeting loader) | Hobby tier | ₹0 |
| Domain renewals | | ~₹100 |
| **Subtotal (pre-GST)** | | **₹790 to ₹910** |
| **18% GST on the AWS and GCP lines** | | **₹125 to ₹145** |
| **Total with GST** | | **₹915 to ₹1,055** |

**Static IP, rechecked (review point 3).** Google's VPC pricing page, read 15 December 2026, says in as many words: "Google Cloud considers a static external IP address as in use if it is associated with a VM instance whether the instance is running or stopped." The in-use rate is $0.005/hr, so ₹336 a month whether `jitsi-vm` runs or not. Detaching the address does not help: a reserved but unassigned static IP is charged at $0.01/hr ($0.012/hr in asia-south1), which is worse. The only way to stop paying is to delete the address, which changes the DNS record. ₹336 a month is the price of keeping the `meet` domain stable.

**Disk, rechecked (review point 3).** `gcloud compute disks describe jitsi-vm` shows the boot disk is **pd-standard, 20 GB**. Google's disk pricing page lists pd-standard at $0.048 per GB-month with the **first 30 GB free per month**, so this disk currently costs nothing. The 8 December report's ₹74 line was therefore too high, which partially offsets the increases elsewhere in this revision.

### Image storage (review point 7)

* **GCP, measured live:** Artifact Registry holds **35 GB** across three repositories: `vmtb-services` in asia-southeast1 at 26,727.925 MB, `paddle-ocr` in asia-southeast1 at 8,234.520 MB, and `paddle-ocr` in asia-south1 at 81.751 MB. At ~$0.10 per GB-month that is about **₹323 per month**, which is the single biggest line in the fixed-cost table after the static IP. Deleting stale image tags is the direct fix.
* **AWS:** four active ECR repositories in `ap-south-1` (`convert-doc2png-v2`, `extract-summarize-v2`, `ocr2ano`, `apply-redaction-changes`) plus one dead repo in `us-east-1`. ECR storage is $0.10 per GB-month (first 500 MB free for the first year). **Image sizes cannot be read without AWS access**, so this line is an estimate: 2 to 8 GB of images would be ₹18 to ₹74 per month.

### Supabase free-plan risks (review point 7)

We are on the Free plan, which costs ₹0 today. The official limits (supabase.com/pricing, read 15 Dec 2026) are 500 MB database, 5 GB egress, 1 GB file storage, 50,000 monthly active users, 2 active projects, and **projects pause after 1 week of inactivity**. Exceeding a free limit does not produce an overage bill: Supabase restricts instead. Their billing FAQ lists the possible restrictions as pausing projects, switching the database to read-only, and returning HTTP 402 for API requests. The risks are therefore availability, not money:

* a quiet week pauses the project and the product is down until someone resumes it
* a traffic spike can start returning 402s to the app rather than charging us
* Free includes **no backups**; Pro at **$25/month** (about ₹2,305) adds 7-day daily backups, and point-in-time recovery is a separate **$100/month** add-on (about ₹9,219)

### Android costs (review point 7)

The Android app lives in a separate repo (`vmtb-android-app`, Expo/React Native, package `com.harishbabu2007.vmtb`).

* **Google Play Console: US$25 one-time registration** (about ₹2,305). Google's own wording is "one-time"; no annual or recurring fee appears on the pages read (support.google.com/googleplay/android-developer/answer/6112435, read 15 Dec 2026). There is no per-listing fee; Google's service fee of 15% applies only to paid apps and subscriptions, which does not apply to us.
* **Builds:** the Expo free plan includes **15 Android builds per month** and over-the-air updates to 1,000 monthly active users (expo.dev/pricing, read 15 Dec 2026). If we outgrow that, the Starter plan is **$19/month** (about ₹1,752).

### Per-use charges outside the two main questions

| Item | Rate |
|---|---|
| WhatsApp OTP and notifications through Gupshup (India, authentication and utility categories, both ₹0.145) | ₹0.145 per message + 18% GST, about ₹0.17 per message |
| Internet egress on meetings | ₹11.1 per GiB (Premium Tier, first 1 GiB per month free) |
| GitHub Actions CI/CD | 2,000 minutes per month free for private repos, then $0.006 per Linux minute |
| AWS side (Lambda, S3, Bedrock, ECR) | no idle charges, only usage, plus 18% GST |
| GCP free tiers that offset low usage | Cloud Run instance-based: first 240,000 vCPU-seconds and 450,000 GiB-seconds per month; Cloud Logging: first 50 GiB per month; Gemini Flash-Lite free tier at low volume |
| AWS Lambda free tier | 1 million requests and 400,000 GB-seconds per month (this is an **AWS** free tier, not a GCP one) |

### GST (review point 7)

AWS and GCP both charge 18% on our bills, so every total in this report shows a pre-GST subtotal, a GST line, and a GST-inclusive total:

* **AWS:** "GST now applies on all sales of cloud services made by AWS India to buyers in India", charged as IGST at 18% for buyers outside Delhi (aws.amazon.com/tax-help/india/, read 15 Dec 2026).
* **GCP:** services sold by Google Cloud India Private Limited to customers with a billing address in India are subject to 18% India GST regardless of GSTIN status, and "Prices shown on Google Cloud SKUs don't include taxes" (support.google.com/cloud/answer/6090602, read 15 Dec 2026).
* **Gupshup** already includes GST in its ₹0.145 rate, so it is not added again.
* Third-party plans (Render, Vercel, Supabase, Expo) are foreign services billed outside India and are shown as invoiced; treat those lines as pre-tax until an invoice says otherwise.

### A worked month, for scale

Assume 50 documents anonymized and summarized, and 20 four-person video meetings of one hour each:

| Line | Calculation | Cost |
|---|---|---|
| 50 documents, both branches | 50 × ₹10 | ₹500 |
| 20 meetings, 4 participants, video | 20 × ₹480 | ₹9,600 |
| Fixed charges | | ₹850 |
| **Subtotal (pre-GST)** | | **about ₹10,950** |
| **18% GST on the AWS and GCP lines** | | **about ₹1,950** |
| **Total with GST** | | **about ₹12,900/month** |

The 8 December report put this month at ₹9,350 without GST. The increase comes from Singapore Tier 2 GPU prices, the measured idle tails, Artifact Registry image storage, and GST. The meetings dominate at this ratio: document processing only overtakes meetings if the volume is in the hundreds of reports against a handful of calls.

---

## Cost blow-ups to watch

1. **An idle GPU.** `stt-service` at **₹115.8/hr is the most expensive object in the system: ₹2,778 a day, about ₹83,400 a month, if an instance is left running.** Anything that pins `min-instances` above zero will burn that. The code is deliberately written so no component writes scaling config; keep it that way. Note the earlier figure of "₹700 a day" in this report was arithmetic error: ₹97/hr × 24 is ₹2,328, and at the correct Singapore rate it is ₹2,778.
2. **Abandoned meetings.** The reapers eventually stop everything, but "eventually" is 10 minutes plus up to a 30-minute scheduler tick for the VM, and the GPU bills ₹115.8/hr that whole time. The measured 6.5 minute idle tail after every meeting is unavoidable at today's settings.
3. **Repeated saves and retries.** No cap: every save and every retry re-runs extract plus summarise and re-reads the whole case.
4. **Video on in large meetings.** Egress is the only line that grows with the square of participants.
5. **Crossing a Supabase free-plan limit.** It does not cost money, it costs availability: read-only, 402 responses, or a paused project.
6. **Raising the GPU quota to 3** (needed for multi-speaker transcription) triples the per-meeting GPU line to ₹385 before GST.

---

## What we could not check (and exactly what would settle it)

1. **Lambda memory, run times and token counts from CloudWatch (review point 4).** No AWS console or CLI access exists in this environment, so the 1024 MB / 2048 MB memory assumptions and the ~150 s / ~60 s durations in sections 1 and 2 are still assumptions. To replace them with measurements, someone with AWS access needs to run:
   * `aws lambda get-function-configuration --function-name VMTB-EXTRACT-SUMMARIZE-V2 --query MemorySize` (and the same for `VMTB-OCR2ANO-V2`, `VMTB-CONVERT-DOC2PNG-V2`, `VMTB-APPLY-REDACTION-CHANGES-V2`) for the real memory settings
   * CloudWatch metrics for each function over a representative 30 days: `Duration` (p50 and p99), `BilledDuration`, `MemoryUsedInBytes`, `Invocations`, `Errors`, `Throttles`
   * token counts, which Lambda does not emit as a metric: either the `usage.input_tokens` / `usage.output_tokens` fields the Lambdas receive from Bedrock (present in CloudWatch Logs if the responses are logged), or `aws ce get-cost-and-usage` filtered to Amazon Bedrock for actual spend by model
   * with those four numbers the compute lines in sections 1 and 2 become measured instead of assumed, and the token tables can be checked against reality
2. **Actual invoice totals.** There is no AWS console access and `gcloud billing accounts list` returns no accounts, so the report's list-price totals could not be reconciled against a real bill. That comparison is the only way to explain a gap between these figures and what we are actually charged.
3. **ECR image sizes** (needed to firm up the ₹18 to ₹74 image-storage estimate above).
4. **Which Gupshup billing model our account is on** (Appendix B, item 4).

---

## Appendix A: price list, with the URL and date each price was read

Every price below was fetched from the listed URL on **15 December 2026** unless another date is given. INR conversions use 1 USD = 92.19 INR.

| Item | USD list price | INR | Source | Read |
|---|---|---|---|---|
| Bedrock Qwen3-VL 235B, ap-south-1 input | $0.62 per million tokens | ₹57.16 per million | https://aws.amazon.com/bedrock/pricing/ | 15 Dec 2026 |
| Bedrock Qwen3-VL 235B, ap-south-1 output | $3.13 per million tokens | ₹288.55 per million | https://aws.amazon.com/bedrock/pricing/ | 15 Dec 2026 |
| Bedrock Qwen3-235B-2507, ap-south-1 input | $0.26 per million tokens | ₹23.97 per million | https://aws.amazon.com/bedrock/pricing/ | 15 Dec 2026 |
| Bedrock Qwen3-235B-2507, ap-south-1 output | $1.04 per million tokens | ₹95.88 per million | https://aws.amazon.com/bedrock/pricing/ | 15 Dec 2026 |
| Gemini 3.1 Flash-Lite, Vertex input | $0.25 per million tokens | ₹23.05 per million | https://cloud.google.com/vertex-ai/generative-ai/pricing | 15 Dec 2026 |
| Gemini 3.1 Flash-Lite, Vertex output | $1.50 per million tokens | ₹138.29 per million | https://cloud.google.com/vertex-ai/generative-ai/pricing | 15 Dec 2026 |
| Cloud Run L4 GPU, **Singapore (Tier 2, non-zonal)**, used by `stt-service` and `paddle-ocr-job` | $0.00022404 per second | ₹0.02066/s, ₹74.4/hr | https://cloud.google.com/run/pricing | 15 Dec 2026 |
| Cloud Run L4 GPU, Mumbai (Tier 1, non-zonal), shown only for comparison | $0.0001867 per second | ₹0.01721/s, ₹62.0/hr | https://cloud.google.com/run/pricing | 15 Dec 2026 |
| Cloud Run L4 GPU zonal redundancy, Singapore (not used, both services disable it) | $0.00034908 per second | ₹0.03218/s | https://cloud.google.com/run/pricing | 15 Dec 2026 |
| Cloud Run CPU, Singapore Tier 2 | $0.0000216 per vCPU-second | ₹0.00199 per vCPU-second | https://cloud.google.com/run/pricing | 15 Dec 2026 |
| Cloud Run memory, Singapore Tier 2 | $0.0000024 per GiB-second | ₹0.000221 per GiB-second | https://cloud.google.com/run/pricing | 15 Dec 2026 |
| Cloud Run CPU, Mumbai Tier 1 (used by `trigger-ocr-service`) | $0.000018 per vCPU-second | ₹0.00166 per vCPU-second | https://cloud.google.com/run/pricing | 15 Dec 2026 |
| Cloud Run memory, Mumbai Tier 1 | $0.000002 per GiB-second | ₹0.000184 per GiB-second | https://cloud.google.com/run/pricing | 15 Dec 2026 |
| Cloud Run request-based billing, Singapore (proxy, worker, activation backend): active CPU, idle CPU, memory, requests | $0.0000336 / $0.0000035 / $0.0000035 per second, $0.40 per million requests | ₹0.0031 / ₹0.000323 / ₹0.000323 per second | https://cloud.google.com/run/pricing | 15 Dec 2026 |
| Cloud Run free tier, instance-based | first 240,000 vCPU-seconds and 450,000 GiB-seconds per month | | https://cloud.google.com/run/pricing | 15 Dec 2026 |
| GPU billing rule ("GPU is billed for the entire duration of the instance lifecycle") | | | https://docs.cloud.google.com/run/docs/configuring/services/gpu | 15 Dec 2026 |
| Compute Engine e2-medium, asia-south1 | $0.04024218 per hour | ₹3.71 per hour | https://cloud.google.com/products/compute/pricing/general-purpose | 15 Dec 2026 |
| pd-standard persistent disk, first 30 GiB free then per GB-month | $0.048 per GB-month | ₹4.42 per GB-month | https://cloud.google.com/compute/disks-image-pricing | 15 Dec 2026 |
| Static external IP in use on a running **or stopped** VM | $0.005 per hour | ₹0.46/hr, ₹336/month | https://cloud.google.com/vpc/pricing | 15 Dec 2026 |
| Static external IP reserved but unassigned (asia-south1) | $0.012 per hour | ₹1.11 per hour | https://cloud.google.com/vpc/pricing | 15 Dec 2026 |
| Internet egress, Premium Tier (first 1 GiB per month free) | $0.12 per GiB | ₹11.06 per GiB | https://cloud.google.com/vpc/pricing | 15 Dec 2026 |
| Artifact Registry storage (first 0.5 GB free) | $0.000136986 per GiB-hour (about $0.10 per GB-month) | ₹9.22 per GB-month | https://cloud.google.com/artifact-registry/pricing | 15 Dec 2026 |
| Cloud Storage standard, asia-south1 | $0.02 per GiB-month | ₹1.84 per GiB-month | https://cloud.google.com/storage/pricing | 15 Dec 2026 |
| Cloud Logging (first 50 GiB per project per month free) | $0.50 per GiB | ₹46.10 per GiB | https://cloud.google.com/logging/pricing | 15 Dec 2026 |
| Secret Manager active versions (included allowance, then per GB-month) | $0.000082192 per GiB-hour (about $0.06 per GB-month) | ₹5.54 per GB-month | https://cloud.google.com/secret-manager/pricing | 15 Dec 2026 |
| AWS Lambda, ap-south-1 | $0.0000166667 per GB-second, $0.20 per million requests | ₹0.00154 per GB-second, ₹18.44 per million requests | https://aws.amazon.com/lambda/pricing/ and https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSLambda/current/ap-south-1/index.json | 15 Dec 2026 |
| AWS Lambda free tier | 1 million requests and 400,000 GB-seconds per month | | https://aws.amazon.com/lambda/pricing/ | 15 Dec 2026 |
| S3 standard, ap-south-1 | $0.025 per GB-month, $0.005 per 1,000 PUT, $0.004 per 10,000 GET | ₹2.30 per GB-month | https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/ap-south-1/index.json | 15 Dec 2026 |
| ECR storage, ap-south-1 | $0.10 per GB-month | ₹9.22 per GB-month | https://aws.amazon.com/ecr/pricing/ | 15 Dec 2026 |
| GST on AWS cloud services in India | 18% (IGST outside Delhi) | | https://aws.amazon.com/tax-help/india/ | 15 Dec 2026 |
| GST on Google Cloud in India | 18% (Google Cloud India Private Limited, regardless of GSTIN); SKU prices exclude tax | | https://support.google.com/cloud/answer/6090602 | 15 Dec 2026 |
| Gupshup WhatsApp India, authentication (OTP) and utility message | ₹0.145 + 18% GST | ~₹0.17 per message | Gupshup rupee pay-as-you-go rate card, updated 13 Oct 2026 | 8 Dec 2026 |
| Supabase Free / Pro | $0 / $25 per month per project; PITR add-on $100 per month | ₹0 / ₹2,305; PITR ₹9,219 | https://supabase.com/pricing and https://supabase.com/docs/guides/platform/billing-faq | 15 Dec 2026 |
| Render Hobby / small service compute | $0 workspace + $7 per month compute (512 MB) | ₹645 per month | https://render.com/pricing | 15 Dec 2026 |
| Vercel Hobby / Pro | $0 / $20 per month | ₹0 / ₹1,844 per month | https://vercel.com/pricing | 15 Dec 2026 |
| GitHub Actions, private repos | 2,000 minutes per month free, then $0.006 per Linux minute | ₹0.55 per minute | https://github.com/pricing and https://docs.github.com/en/billing/managing-billing-for-your-products/managing-billing-for-github-actions/about-billing-for-github-actions | 15 Dec 2026 |
| Google Play Console registration | US$25 one-time | ₹2,305 one-time | https://support.google.com/googleplay/android-developer/answer/6112435 | 15 Dec 2026 |
| Expo EAS Free / Starter | 15 Android builds per month and 1,000 OTA MAUs free / $19 per month | ₹0 / ₹1,752 per month | https://expo.dev/pricing | 15 Dec 2026 |
| USD to INR | | 92.19 (ECB reference rate for 14 Dec 2026) | https://api.frankfurter.app/latest?from=USD&to=INR | 15 Dec 2026 |

## Appendix B: assumptions and things we could not read directly

1. **Lambda memory sizes.**  1024 MB and 2048 MB are assumed for the three main Lambdas. If they are actually configured at 3032 MB, the compute lines roughly triple, which adds about ₹1 per report. Still small next to the model calls.
2. **`paddle-ocr-job` runtime.** For the job spec (8 vCPU, 32 GiB, 1× L4) A dense 10-page scan could take longer and push the OCR line past ₹4.
3. **Token counts.** Prompt sizes come from the actual files in `prompts/`, but page content varies, and image tokenisation (roughly 32 pixels per token, with some hosted versions capping at 1,280 tokens per image) carries up to about 2.7× uncertainty on the vision lines.
4. **Gupshup billing model.** The ₹0.145 rate is from Gupshup's rupee pay-as-you-go rate card (updated 13 Oct 2026). Their USD self-serve model ($0.001 per message plus Meta at actuals) would come to about ₹0.24 with GST instead, and their pricing page contradicts itself on whether there is a ₹0 or a ₹5,999 monthly platform fee. Which of these applies to our account was not verified.
5. **Lambda memory, duration and token counts were not measured.** See "What we could not check" for the exact CloudWatch metrics and commands needed; there is no AWS access from this environment.
6. **ECR image sizes were not measured**, so the AWS image-storage line is an estimate of ₹18 to ₹74 per month.
7. **Proxy CPU billing.** The proxy is priced as CPU-active for the whole session, on the basis that an open WebSocket counts as an in-flight request under request-based billing. If Google bills CPU only while audio frames are being processed, that line halves.
8. **Invoice totals were not reconciled.** No AWS console access and no GCP billing account access (`gcloud billing accounts list` returns nothing), so this report is built entirely from list prices and live resource reads, not from bills.

## Appendix C: repository sources

- `docs/CLOUD_INVENTORY.md`, `docs/DOCUMENT_AI_PIPELINE.md`, `docs/MEETING_TRANSCRIPTION_PIPELINE.md`, `docs/JITSI_VM_OPERATIONS.md`
- `main/supabase/migrations/20260915_case_verification_and_regeneration.sql` (regeneration cap), `main/supabase/migrations/20260918_case_pipeline_runs.sql` (regenerate, edit and retry semantics)
- `main/Cloud Functions/AWS/VMTB-EXTRACT-SUMMARIZE-V2/lambda_function.py` (model IDs from environment, document listing, retries), `main/Cloud Functions/AWS/VMTB-OCR2ANO-V2/lambda_function.py` (chunking and retries)
- `stt-service/app/main.py` (`/ready`, WebSocket endpoint, `STT_IDLE_TIMEOUT_SECONDS`), `opus-transcriber-proxy/src/sttWarmer.ts` and `src/server.ts` (warmer lifecycle)
- `.github/workflows/`, `main/Cloud Functions/`, `opus-transcriber-proxy/src/`, `transcript-worker/`
- Android app repo: `/home/harish/Code/DCP/vmtb-android-app` (`eas.json`, `app.json`)
