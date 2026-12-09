import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useCaseCreation } from '../context/CaseCreationContext';
import { useCases } from '../context/CasesContext';
import { useAuth } from '../context/AuthContext';
import { useRolePrefix } from '../components/RoleRoute';
import { useOnboarding } from '../context/OnboardingContext';
import { showToast } from '../utils/toast';
import { startRun } from '../services/pipelineService';
import { supabase } from '../Supabase/client';

interface Document {
  id: string;
  name: string;
  size: string;
  type: 'Clinical' | 'Text';
  storagePath: string;
  mimeType?: string;
}

const API_BASE = 'https://gzgrswe52e.execute-api.ap-south-1.amazonaws.com/dev';

const getUploadConfiguration = async (): Promise<{
  requestId: string;
  uploadUrl: string;
  uploadPrefix: string;
  uploadFields: Record<string, string>;
}> => {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('You must be logged in to do this.');
  const response = await fetch(`${API_BASE}/get-upload-urls`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to get upload configuration: ${errorText}`);
  }

  const data = await response.json();

  const parsedPayload = typeof data?.body === 'string'
    ? JSON.parse(data.body)
    : data?.body && typeof data.body === 'object'
      ? data.body
      : data;

  const normalizedRequestId =
    parsedPayload?.request_id ?? parsedPayload?.requestId ?? null;

  const normalizedUploadUrl =
    parsedPayload?.upload_url ?? parsedPayload?.uploadUrl ?? parsedPayload?.upload?.url ?? null;

  const normalizedUploadPrefix =
    parsedPayload?.upload_prefix ?? parsedPayload?.uploadPrefix ?? parsedPayload?.upload?.prefix ?? '';

  const normalizedUploadFields =
    parsedPayload?.fields ?? parsedPayload?.formFields ?? parsedPayload?.upload?.fields ?? {};

  if (
    !parsedPayload ||
    !normalizedRequestId ||
    !normalizedUploadUrl ||
    !normalizedUploadPrefix ||
    !normalizedUploadFields ||
    typeof normalizedUploadFields !== 'object'
  ) {
    throw new Error('Invalid upload configuration response from server');
  }

  return {
    requestId: normalizedRequestId,
    uploadUrl: normalizedUploadUrl,
    uploadPrefix: normalizedUploadPrefix,
    uploadFields: normalizedUploadFields,
  };
};

const uploadFilesToS3 = async (
  files: { name: string; file: File }[],
  uploadUrl: string,
  uploadPrefix: string,
  uploadFields: Record<string, string>
): Promise<void> => {
  for (const pendingFile of files) {
    const formData = new FormData();
    Object.entries(uploadFields).forEach(([fieldKey, value]) => {
      if (fieldKey !== 'key' && fieldKey !== 'acl') {
        formData.append(fieldKey, value);
      }
    });

    const serverProvidedKey = uploadFields.key;
    const fileKey = serverProvidedKey
      ? serverProvidedKey.replace('${filename}', pendingFile.name)
      : `${uploadPrefix}${pendingFile.name}`;

    formData.append('key', fileKey);
    formData.append('file', pendingFile.file);

    const response = await fetch(uploadUrl, { method: 'POST', body: formData });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to upload ${pendingFile.name}: ${errorText}`);
    }
  }
};

/**
 * Case creation, shared by the (now single) creation wizard step that
 * submits it. A sample-only draft (the walkthrough) skips upload, the
 * database and the pipeline entirely and just opens /sample-case; a real
 * draft uploads to S3, creates the case **and its first pipeline run in one
 * server transaction** (create_case_with_initial_run RPC), navigates to
 * /my-cases, then triggers the run in the background — see issue #65.
 */
export function useCreateCase() {
  const navigate = useNavigate();
  const rolePrefix = useRolePrefix();
  const { user } = useAuth();
  const { step1Data, pendingFiles, caseExplanation, clearAll, setSampleDemo } = useCaseCreation();
  const { createCase } = useCases();
  const { caseSectionRunning, complete } = useOnboarding();

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A double click (or the tour clicking through) must only create one case.
  const isNavigatingAway = useRef(false);

  const clinicalFiles = pendingFiles.filter(f => f.type === 'Clinical');
  // A case made only from the walkthrough's sample report. It skips upload,
  // the database and the pipeline entirely (see SampleCase.tsx).
  const isSampleCase = pendingFiles.length > 0 && pendingFiles.every(f => f.isSample);

  const handleCreateCase = async () => {
    if (isNavigatingAway.current) return;
    setError(null);

    if (isSampleCase) {
      if (!step1Data) return;
      setSampleDemo({
        caseName: step1Data.caseName,
        patientName: step1Data.patientName,
        cancerType: step1Data.cancerType,
        explanation: caseExplanation,
        questions: [],
      });
      // The sample page clears the draft once it has mounted. Clearing it
      // here would re-render this page (navigation is a transition) and its
      // "no draft" redirect would win.
      isNavigatingAway.current = true;
      navigate(`${rolePrefix}/sample-case`);
      return;
    }

    setLoading(true);

    try {
      if (!step1Data || !user) {
        throw new Error('Missing required data. Please restart case creation.');
      }

      if (clinicalFiles.length === 0 && !caseExplanation.trim()) {
        throw new Error('Add at least one document or describe the case before creating it.');
      }

      const filesToUpload = [...clinicalFiles];

      const { requestId, uploadUrl, uploadPrefix, uploadFields } = await getUploadConfiguration();

      if (filesToUpload.length > 0) {
        await uploadFilesToS3(filesToUpload, uploadUrl, uploadPrefix, uploadFields);
      }

      const documentsMetadata: Document[] = pendingFiles.map(pf => ({
        id: pf.id,
        name: pf.name,
        size: pf.size,
        type: pf.type,
        storagePath: `${uploadPrefix}${pf.name}`,
        mimeType: pf.mimeType,
      }));

      // One RPC, one transaction: the case, its documents, the explanation
      // and the first (pending) pipeline run are created all-or-nothing
      // (issue #65), so an interrupted chain can never leave a case
      // "In Progress" with nothing processing it.
      const { runId } = await createCase(
        {
          caseName: step1Data.caseName,
          patientName: step1Data.patientName,
          age: null,
          sex: null,
          cancerType: step1Data.cancerType,
          summary: null,
          requestId: requestId,
        },
        documentsMetadata,
        [],
        [],
        caseExplanation,
      );

      // A real first case stands in for the walkthrough's sample case: the
      // case section is done, and the case's own tips take over.
      if (caseSectionRunning) complete(['case_flow']);

      isNavigatingAway.current = true;
      navigate(`${rolePrefix}/my-cases`);

      showToast.success('Case created successfully!');
      clearAll();

      // Trigger the run now that the server has confirmed creation. If this
      // fails (or the tab closes first) the run simply stays `pending`:
      // _expire_stale_runs marks it failed / NOT_STARTED after 2 minutes and
      // the owner gets "Processing didn't start" with a Retry. Case creation
      // no longer falls back to the untracked trigger (no run_id) — issue #65.
      try {
        await startRun(runId);
      } catch (startErr) {
        console.error('Case created, but starting its run failed; it will be offered as a Retry', startErr);
      }
    } catch (err: unknown) {
      console.error('Case creation failed:', err);
      const errorMessage = err instanceof Error ? err.message : 'Failed to create case';
      setError(errorMessage);
      showToast.error(errorMessage);
    } finally {
      setLoading(false);
    }
  };

  return { handleCreateCase, loading, error, setError, isSampleCase };
}
