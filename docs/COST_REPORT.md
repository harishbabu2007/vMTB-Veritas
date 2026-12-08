# vmtb cost report

**Date:** 8 December 2026
**Scope:** the live deployment recorded in `docs/CLOUD_INVENTORY.md`, priced at published list rates as of this date.
**Requested assumption:** document figures are for a **10-page report**, meeting figures are for a **1-hour meeting**.
**Currency:** every figure below is in INR. Conversion used: **1 USD = 92.7 INR** (mid-market, 8 Dec 2026). Provider prices are published in USD, so the appendix at the end lists the USD rate and the INR conversion for each item.

---

## Answers at a glance

| # | Question | Answer |
|---|---|---|
| 1 | What does it cost if a report is summarised? | **about ₹4** for 10 pages (range ₹3 to ₹6) |
| 2 | What does it cost if a report is anonymized? | **about ₹6** for 10 pages (range ₹5 to ₹7) |
| 3 | What does a 1-hour meeting cost? | **about ₹120** (range ₹110 to ₹140), roughly 85% of it the transcription GPU |
| 4 | Does cost vary for one member vs multiple? | **Yes, close to linear.** Every participant who sends audio gets its own GPU transcription instance (capped at 3), and video egress grows with the square of the participant count |
| 5 | What other parameters does cost depend on? | Page count, re-runs on save, image resolution, meeting duration, unmuted participants, video vs audio, idle timers, cloud region |
| 6 | Are there other charges? | Yes: **about ₹430 to ₹450 per month of fixed charges** (static IP ₹338, VM disk ₹74, storage, secrets), plus WhatsApp OTP at ₹0.17 per message and video egress at ₹11.1 per GiB |

A normal document upload runs both branches (summarise and anonymize) together, so budget **about ₹10 per 10-page document**, not ₹4 or ₹6 alone.

---

## Where everything runs

Two pipelines that share nothing except the S3 bucket. Every GCP resource below lives in the **`vmtb-new`** project (the old `vmtb` project is not used anymore and our account no longer has access to it). Verified live via `gcloud` on 8 Dec 2026 except where marked.

| Component | Cloud | Region | Spec | How it bills |
|---|---|---|---|---|
| `VMTB-EXTRACT-SUMMARIZE-V2` (summarise) | AWS Lambda | ap-south-1 | 1024 MB assumed, runs ~2 to 3 min per document | GB-seconds + requests |
| `VMTB-OCR2ANO-V2` (anonymize LLM step) | AWS Lambda | ap-south-1 | 2048 MB assumed, runs ~1 min per document | GB-seconds + requests |
| `ConvertPdf2Png` | AWS Lambda | ap-south-1 | 1024 MB assumed, ~20 s per document | GB-seconds + requests |
| Trigger, apply-redaction, misc Lambdas | AWS Lambda | ap-south-1 | short invocations | GB-seconds + requests |
| Document storage | AWS S3 | ap-south-1 | `vmtb-bedrock-qwen-bucket-v2` + uploads bucket | storage + PUT/GET |
| `paddle-ocr-job` (OCR) | GCP Cloud Run Job | `vmtb-new`, asia-southeast1 (Singapore) | 8 vCPU, 32 GiB, 1× NVIDIA L4, 10-min task timeout, 0 retries; observed 58 to 80 s per run | GPU-seconds + vCPU/GiB-seconds |
| `trigger-ocr-service` (starts the OCR job) | GCP Cloud Run | `vmtb-new`, asia-south1 (Mumbai) | 1 vCPU, 512 MiB, scale-to-zero (min 0, max 20) | per-second while handling a request |
| `stt-service` (speech to text) | GCP Cloud Run | asia-southeast1 (Singapore) | 4 vCPU, 16 GiB, 1× NVIDIA L4, concurrency 1, max 3 instances, scale-to-zero, CPU throttling off | per-second while an instance is up |
| `opus-transcriber-proxy` | GCP Cloud Run | asia-southeast1 | 1 vCPU, 512 MiB, max 10 | per-second while up |
| `transcript-worker` | GCP Cloud Run | asia-southeast1 | 1 vCPU, 512 MiB | per-second while up |
| `jitsi-activation-backend` | GCP Cloud Run | asia-southeast1 | 1 vCPU, 512 MiB, max 3 | per-second while up |
| `jitsi-vm` (Jitsi Meet, JVB, Prosody) | GCP Compute Engine | asia-south1-c | e2-medium (2 vCPU, 4 GiB), 20 GB disk, scales to zero | per-hour while running |
| `jitsi-static-ip` | GCP VPC | asia-south1 | reserved, attached to the VM | **₹0.46/hr whether the VM is running or not** |
| Minutes of meeting | Vertex AI | global | `gemini-3.1-flash-lite` | per token |
| OTP messages | Gupshup (WhatsApp) | third party | per message | per message |
| Main app / meeting loader | Render / Vercel | third party | plans not verified | plan price |

The Bedrock models used by the document pipeline are `qwen.qwen3-vl-235b-a22b` (vision, extraction and visual PII) and `qwen.qwen3-235b-a22b-2507-v1:0` (text, summary and text PII), both called in `ap-south-1`.

---

## 1. Cost to summarise a 10-page report

### What actually happens

The browser uploads the PDF to S3 through a presigned URL. A trigger Lambda fires `ConvertPdf2Png`, which renders every page at 2× zoom (about 1191×1684 px for an A4 page) and writes `page_N.png` back to S3. Then `VMTB-EXTRACT-SUMMARIZE-V2` runs: it walks the pages one at a time (`BATCH_SIZE = 1`, so there is no batching discount), shrinks each page to fit inside 800×800, and sends it to the vision model with the OCR prompt. When all pages are extracted, it makes a single text-model call with the summary prompt and forces the answer into a JSON schema.

### Cost per page (expected case)

| Line | Tokens | Rate | Cost |
|---|---|---|---|
| Page image (A4 thumb fits to ~566×800, roughly 32 px per image token) | 450 | ₹57.47 per million | ₹0.026 |
| OCR prompt (`prompts/ocr_prompt.txt`) | 350 | ₹57.47 per million | ₹0.020 |
| Model output (full-page structured text, `maxTokens` 4096) | 1,000 | ₹290.15 per million | ₹0.290 |
| **Per page** | | | **₹0.34** |
| **× 10 pages** | | | **₹3.36** |

### Summary call (one per document)

| Line | Tokens | Rate | Cost |
|---|---|---|---|
| Summary prompt (`prompts/summary_prompt.txt`) | 1,000 | ₹24.10 per million | ₹0.024 |
| Extracted text from 10 pages | 10,000 | ₹24.10 per million | ₹0.241 |
| Summary JSON output | 1,200 | ₹96.41 per million | ₹0.116 |
| **Total** | | | **₹0.38** |

### Compute and storage

| Line | Assumption | Cost |
|---|---|---|
| `VMTB-EXTRACT-SUMMARIZE-V2` Lambda | 1024 MB × ~150 s | ₹0.24 |
| `ConvertPdf2Png` Lambda | 1024 MB × ~20 s | ₹0.03 |
| Lambda requests | ~20 invocations | under ₹0.01 |
| S3 PUT/GET + a few MB of page images | 11 objects | under ₹0.05 |

### Total

**About ₹4 per 10-page report.** Range ₹3 to ₹6. The spread comes from two things: how text-heavy the pages are (output tokens are the expensive side at ₹290 per million), and how the vision model tokenises the image. Our own image-token estimate carries real uncertainty, up to about 1,280 tokens per image on some hosted versions of this model, which alone can move the number by ₹1 to ₹2.

At low monthly volume the AWS Lambda free tier (1 million requests plus 400,000 GB-seconds per month) absorbs the compute lines completely, so the marginal cost of one more report is essentially the Bedrock calls.

---

## 2. Cost to anonymize a 10-page report

### What actually happens

Same PDF-to-PNG conversion, shared with the summarise branch. Then `paddle-ocr-job`, a Cloud Run Job running PaddleOCR on an L4 GPU in `asia-southeast1`, OCRs every page, writes the text and line boxes to S3, and calls the `VMTB-OCR2ANO-V2` Lambda. The job is started by `trigger-ocr-service` in `asia-south1`. That Lambda makes two LLM passes per page: a text pass over the numbered OCR lines to flag PII, and a vision pass over the page image resized to 1600 px on the long edge to flag logos, handwriting, stamps and similar non-text identifiers. When the owner approves the redaction, `VMTB-APPLY-REDACTION-CHANGES-V2` rewrites the images. That last step has no LLM call in it.

### OCR job (measured)

Read from the live job definition and its execution history: 8 vCPU, 32 GiB, 1× NVIDIA L4, 10-minute task timeout, no retries. The last three executions took 58, 65 and 80 seconds end to end. Singapore is Tier 2 for CPU and RAM; the L4 rate is the same everywhere.

| Line | Basis | Cost |
|---|---|---|
| GPU | 1× L4 × ₹0.0173/s × 65 s | ₹1.13 |
| CPU | 8 vCPU × ₹0.00167/vCPU-s × 65 s | ₹0.87 |
| Memory | 32 GiB × ₹0.000185/GiB-s × 65 s | ₹0.39 |
| **Subtotal** | | **₹2.4** (at 58 s: ₹2.1, at 80 s: ₹2.9) |

### LLM passes per page (expected case)

| Pass | Input tokens | Output tokens | Cost per page |
|---|---|---|---|
| Text PII (Qwen3-235B text: 250 prompt + 800 OCR lines) | 1,050 | 300 | ₹0.054 |
| Vision PII (Qwen3-VL: 1600 px page is ~1131×1600, about 1,770 image tokens, plus 550 prompt) | 2,320 | 400 | ₹0.249 |
| **Per page** | | | **₹0.30** |
| **× 10 pages** | | | **₹3.03** |

### Compute and storage

| Line | Assumption | Cost |
|---|---|---|
| `VMTB-OCR2ANO-V2` Lambda | 2048 MB × ~60 s | ₹0.19 |
| `VMTB-APPLY-REDACTION-CHANGES-V2` (on approval) | 1024 MB × ~15 s, no LLM | ₹0.03 |
| S3 reads and redacted-image writes | | under ₹0.05 |

### Total

**About ₹6 per 10-page report.** Range ₹5 to ₹7. The OCR job figure is now measured from real executions rather than guessed; the remaining spread comes from how text-heavy the pages are.

### Both branches together

A normal save fires summarise and anonymize concurrently on the same upload:

| Scenario | Cost |
|---|---|
| Summarise only (10 pages) | ₹4 (₹3 to ₹6) |
| Anonymize only (10 pages) | ₹6 (₹5 to ₹7) |
| **Normal upload, both branches** | **₹10** (₹8 to ₹13) |

One thing worth flagging: every save by the owner re-runs extract plus summarise, with a regeneration cap of 5. A document edited five times can therefore cost up to ₹15 to ₹20 on the summarise side instead of ₹4. The anonymize branch does not repeat on edits, only the redaction apply step does, and that one is nearly free.

---

## 3. Cost of a 1-hour meeting

### What actually happens

`jitsi-activation-backend` starts `jitsi-vm` on demand. The JVB on the VM opens one transcription WebSocket to `opus-transcriber-proxy` for the meeting. The proxy decodes the participant-tagged Opus audio and opens **one STT connection per participant**. `stt-service` runs each of those on its own GPU instance because it is deployed with concurrency 1. When the meeting ends, `transcript-worker` uploads the transcript to GCS and calls Gemini Flash-Lite to generate the minutes, then asks the backend to stop the VM.

### Cost of a 1-hour meeting, one participant

| Component | Spec and duration | Rate | Cost |
|---|---|---|---|
| `stt-service` GPU instance | 4 vCPU + 16 GiB + 1× L4, up for the whole session plus about 3 min of cold start and scale-down tail | GPU ₹62.3/hr, CPU ₹24.0/hr, RAM ₹10.7/hr | **₹100 to ₹105** |
| `jitsi-vm` | e2-medium, meeting + idle tail (10 min idle guard, then up to one 30-min scheduler tick) | ₹3.73/hr | ₹4 to ₹6.5 |
| `opus-transcriber-proxy` | 1 vCPU / 512 MiB, held open for the session | ₹6.3 to ₹12.6/hr | ₹6.5 to ₹13 |
| `transcript-worker` | a few minutes at the end of the meeting | | ₹0.3 to ₹0.5 |
| Minutes of meeting (Gemini Flash-Lite) | ~13,000 input tokens, ~2,000 output | ₹23.2/M in, ₹139/M out | ₹0.6 |
| `jitsi-activation-backend` | start, stop and reap calls | | ₹0.3 |
| Internet egress (audio only) | under 0.5 GiB | ₹11.1 per GiB | ₹1 to ₹3 |
| Supabase, GCS, Pub/Sub, Cloud Scheduler | | | under ₹1 |
| **Total** | | | **₹115 to ₹130** |

**Answer: about ₹120 for a 1-hour meeting with one participant.** The transcription GPU alone is ₹100 of that, so it is about 85% of the bill.

If transcription is switched off for a meeting, the GPU, proxy and worker lines disappear entirely and only the VM bills: ₹4 to ₹7 for the hour.

---

## 4. Does cost vary for one member vs multiple?

**Yes, and it scales almost linearly up to a cap.** The mechanism is in the proxy code: participants in one meeting share a single JVB-to-proxy WebSocket, but the proxy creates one outgoing connection per participant tag, each with its own decoder and its own STT socket. `stt-service` is deployed with `--concurrency 1`, so each concurrent STT socket needs its own instance, and `--max-instances 3` caps the fleet at three. A participant who never sends audio does not open a connection until they speak, so a mostly muted audience is cheaper than a talkative one.

### Per-hour cost by participant count (video on, 720p, transcription on)

| Participants sending audio | GPU instances | GPU cost | Other services | Video egress | **Total per hour** |
|---|---|---|---|---|---|
| 1 | 1 | ₹100 to ₹105 | ₹12 to ₹18 | ₹1 to ₹3 | **₹115 to ₹125** |
| 2 | 2 | ₹200 to ₹210 | ₹14 to ₹22 | ~₹15 | **₹230 to ₹250** |
| 3 | 3 | ₹300 to ₹315 | ₹16 to ₹25 | ~₹45 | **₹360 to ₹385** |
| 4 or more | 3 (capped) | ₹300 to ₹315 | ₹17 to ₹27 | ₹50 to ₹90 | **₹410 to ₹435** |

Egress grows with N(N−1) because the VM relays every stream to every other participant. A 720p stream is roughly 675 MB per hour, so four participants with video move about 8 GiB out of GCP, which is ₹50 to ₹90 on its own. Audio-only meetings barely register:

| Participants | Audio only egress | Video 720p egress |
|---|---|---|
| 1 | under ₹2 | ₹1 to ₹3 |
| 2 | ₹2 to ₹4 | ~₹15 |
| 3 | ₹3 to ₹6 | ~₹45 |
| 4 | ₹4 to ₹8 | ₹50 to ₹90 |

Two things to be aware of beyond the raw numbers:

- **Four or more simultaneous speakers is also a capacity limit, not just a cost cap.** With `--max-instances 3` and concurrency 1, a fourth STT socket has nowhere to land and will queue until an instance frees up. The cost stops growing but transcription quality for the extra speakers may degrade.
- **The fixed lines do not grow with participants.** The VM, the activation backend and most of the storage and database cost are the same whether one person or five are on the call. What grows is GPU instances and egress.

---

## 5. Other parameters cost depends on

### Document pipeline

1. **Page count.** The dominant parameter. Every page costs one vision call to summarise, and one text-PII plus one vision-PII call to anonymize. Everything scales linearly with pages.
2. **Text density per page.** Output tokens are the expensive side, ₹290 per million on the vision model against ₹57 for input. A page full of lab results costs noticeably more than a mostly blank referral letter.
3. **Image resolution.** Summarise thumbs are capped at 800×800, the vision PII pass uses 1600 px on the long edge. Image tokens scale with pixel area, so these two constants are doing real work in the bill.
4. **Re-runs on save.** Each owner edit re-triggers extract plus summarise, capped at 5 regenerations. Five edits on a 10-page report can push the summarise cost from ₹4 to ₹15 to ₹20.
5. **Whether both branches run.** They normally fire together on one upload, so quoting either ₹4 or ₹6 alone understates a real save.
6. **Retries and continuation loops.** Dense pages make the anonymize Lambda paginate through continuation tokens, which adds calls.
7. **Region and model choice.** Bedrock prices differ between `ap-south-1` and `us-east-1`, and the model IDs are hardcoded in the Lambdas. Swapping models changes the bill directly.

### Meeting pipeline

1. **Duration.** Everything on the GCP side bills per second, so the hour in the question is the multiplier.
2. **Number of participants who actually send audio.** One GPU instance each, capped at 3, as covered above.
3. **Video vs audio.** This is the second-largest lever after the GPU. Video four-person meetings move 8 GiB an hour; audio-only moves almost nothing.
4. **Cold starts.** Each GPU instance takes about a minute to become ready and that time is billed. The proxy deliberately staggers new participant connections to avoid a cold-start stampede, which adds a little latency but does not change cost much.

---

## 6. Other charges

### Fixed monthly charges (billed whether or not anything is used)

| Item | Rate | Per month |
|---|---|---|
| Reserved static IP `jitsi-static-ip` | $0.005/hr, and Google counts it as in use **whether the VM is running or stopped** as long as it stays attached | **₹338** |
| `jitsi-vm` boot disk (20 GB) | $0.04 per GB-month | **₹74** |
| S3 storage (originals, page PNGs, redacted output) | ₹2.30 per GB-month | ₹5 to ₹50 depending on volume |
| Secret Manager, Artifact Registry image storage, Cloud Logging | | ₹10 to ₹30 |
| Supabase | free tier | ₹0 |
| Render (main app hosting) | free tier | ₹0 |
| Vercel (meeting loader) | free tier | ₹0 |
| Domain renewals | | ~₹100/month equivalent |
| **Verifiable fixed total** | | **~₹430 to ₹450/month** |

Note the static IP: the repo documentation claims it only costs money while the VM runs. Google's own pricing page says the opposite. A static external IP is considered in use while it is attached to a VM instance whether the instance is running or stopped, and bills at $0.005/hr either way. Detaching it would drop it to the unattached rate of $0.01/hr, which is worse. The only way to stop paying is to delete the address, which changes the DNS record. ₹338 a month is the price of keeping `meet` domain stable.

### Per-use charges outside the two main questions

| Item | Rate |
|---|---|
| WhatsApp OTP and notifications through Gupshup (India, authentication and utility categories, both ₹0.145) | ₹0.145 per message + 18% GST, about ₹0.17 per message |
| Internet egress on meetings | ₹11.1 per GiB from Mumbai (video meetings are the ones that add up) |
| GitHub Actions CI/CD | within the free tier for a private repo |
| AWS side (Lambda, S3, Bedrock) | no idle charges at all, only usage |
| GCP free tiers that offset low usage | Cloud Run 180,000 vCPU-seconds + 360,000 GiB-seconds per month, Lambda 1M requests + 400K GB-seconds, Gemini Flash-Lite free tier at low volume |

### A worked month, for scale

Assume 50 documents anonymized and summarized, and 20 four-person video meetings of one hour each:

| Line | Calculation | Cost |
|---|---|---|
| 50 documents, both branches | 50 × ₹10 | ₹500 |
| 20 meetings, 4 participants, video | 20 × ₹420 | ₹8,400 |
| Fixed charges | | ₹450 |
| **Total** | | **about ₹9,350/month** |

The meetings dominate at this ratio. Document processing only overtakes meetings if the volume is in the hundreds of reports against a handful of calls.

---

## Cost blow-ups to watch

1. **An idle GPU.** `stt-service` at ₹97/hr is the most expensive object in the system. Anything that pins `min-instances` above zero will burn roughly ₹700 a day doing nothing. The code is deliberately written so no component writes scaling config, keep it that way.
2. **Abandoned meetings.** The reapers eventually stop everything, but "eventually" is 10 minutes plus up to a 30-minute scheduler tick for the VM, and the warm GPU sits there the whole time a session is open.
3. **Repeated regeneration.** Five edits on one report, each re-running the full extract and summarise.
4. **Video on in large meetings.** Egress is the only line that grows with the square of participants.

---

## Appendix A: price list used (USD list price, converted at 92.7)

| Item | USD list price | INR |
|---|---|---|
| Bedrock Qwen3-VL 235B, ap-south-1 input | $0.62 per million tokens | ₹57.47 per million |
| Bedrock Qwen3-VL 235B, ap-south-1 output | $3.13 per million tokens | ₹290.15 per million |
| Bedrock Qwen3-235B-2507, ap-south-1 input | $0.26 per million tokens | ₹24.10 per million |
| Bedrock Qwen3-235B-2507, ap-south-1 output | $1.04 per million tokens | ₹96.41 per million |
| Gemini 3.1 Flash-Lite, Vertex input | $0.25 per million tokens | ₹23.20 per million |
| Gemini 3.1 Flash-Lite, Vertex output | $1.50 per million tokens | ₹139.05 per million |
| Cloud Run L4 GPU | $0.0001867 per second | ₹0.0173 per second, ₹62.3/hr |
| Cloud Run vCPU, Singapore Tier 2 | $0.000018 per vCPU-second | ₹0.00167 per vCPU-second |
| Cloud Run memory, Singapore Tier 2 | $0.000002 per GiB-second | ₹0.000185 per GiB-second |
| Compute Engine e2-medium, asia-south1 | $0.0402 per hour | ₹3.73 per hour |
| Static external IP in use | $0.005 per hour | ₹0.46 per hour, ₹338/month |
| GCP internet egress, Premium from Mumbai | $0.12 per GiB | ₹11.1 per GiB |
| AWS Lambda, ap-south-1 | $0.0000166667 per GB-second, $0.20 per million requests | ₹0.00154 per GB-second |
| S3 standard, ap-south-1 | $0.025 per GB-month, $0.005 per 1,000 PUT | ₹2.30 per GB-month |
| Gupshup WhatsApp India, authentication (OTP) and utility message | ₹0.145 + 18% GST | ~₹0.17 per message |
| USD to INR | | 92.7 (8 Dec 2026) |

## Appendix B: assumptions and things we could not read directly

1. **Lambda memory sizes.** 1024 MB and 2048 MB are assumed for the three main Lambdas. If they are actually configured at 3032 MB, the compute lines roughly triple, which adds about ₹1 per report. Still small next to the model calls.
2. **`paddle-ocr-job` runtime.** The job spec (8 vCPU, 32 GiB, 1× L4) was read live from `vmtb-new`, but the 65-second runtime comes from three executions of documents we have not seen. A dense 10-page scan could take longer and push the OCR line past ₹4.
3. **Token counts.** Prompt sizes come from the actual files in `prompts/`, but page content varies, and image tokenisation (roughly 32 pixels per token, with some hosted versions capping at 1,280 tokens per image) carries up to about 2.7× uncertainty on the vision lines.
4. **Gupshup billing model.** The ₹0.145 rate is from Gupshup's rupee pay-as-you-go rate card (updated 13 Oct 2026). Their USD self-serve model ($0.001 per message plus Meta at actuals) would come to about ₹0.24 with GST instead, and their pricing page contradicts itself on whether there is a ₹0 or a ₹5,999 monthly platform fee. Which of these applies to our account was not verified.

## Appendix C: sources

- Amazon Bedrock pricing for `ap-south-1`, retrieved 8 Dec 2026
- Google Cloud Run pricing and the official GPU cost table in `docs/GPU_ACCESS_MUMBAI.md` (Aug 2026)
- Compute Engine `e2-medium` pricing for `asia-south1`, retrieved 8 Dec 2026
- Google Cloud external IP pricing (static IP in use on a stopped VM still bills), retrieved 8 Dec 2026
- Amazon S3 and Lambda pricing for `ap-south-1`, retrieved 8 Dec 2026
- Vertex AI Gemini Flash-Lite pricing, retrieved 8 Dec 2026
- USD/INR mid-market rate, 8 Dec 2026
- Repository sources: `docs/CLOUD_INVENTORY.md`, `docs/DOCUMENT_AI_PIPELINE.md`, `docs/MEETING_TRANSCRIPTION_PIPELINE.md`, `docs/JITSI_VM_OPERATIONS.md`, `.github/workflows/`, `main/Cloud Functions/`, `opus-transcriber-proxy/src/`, `transcript-worker/`
