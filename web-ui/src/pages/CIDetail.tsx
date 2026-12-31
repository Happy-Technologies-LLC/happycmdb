// Copyright 2026 Happy Technologies LLC
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useRef, useState } from 'react';
import { Banner, ConfirmDialog, Dialog, ErrorBanner } from '@happy-technologies/design-system';
import { useQueryClient } from '@tanstack/react-query';
import { useParams, useNavigate } from 'react-router-dom';
import { useToast } from '@/contexts/ToastContext';
import { forbiddenReason } from '@/lib/forbidden';
import CIDetail from '../components/ci/CIDetail';
import CIForm from '../components/ci/CIForm';
import { CI_QUERY_KEYS, useCI, useDeleteCI, useUpdateCI } from '../hooks/useCIs';
import type { UpdateCIRequest } from '../services/ci.service';

/** As in pages/Inventory.tsx: inline, because the DS joins class names without merging. */
const FORM_DIALOG: React.CSSProperties = { maxWidth: '42rem', maxHeight: '90vh', overflowY: 'auto' };

/** Why the server refused a write: its own reason when the response carries one. Validation errors use `_message`. */
const serverReason = (error: unknown, fallback: string): string => {
  const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  if (response?.status === 403) return forbiddenReason(response.data);
  const body = response?.data as { message?: unknown; _message?: unknown } | undefined;
  const message = body?.message ?? body?._message;
  return typeof message === 'string' && message.trim() !== '' ? message : fallback;
};

/** One CI: its detail, and the in-place edit and delete of it. */
const CIDetailScreen: React.FC<{ ciId: string }> = ({ ciId }) => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const { data: ci } = useCI(ciId);
  const updateCI = useUpdateCI();
  const deleteCI = useDeleteCI();
  const [dialog, setDialog] = useState<'edit' | 'delete' | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // A ref, not isPending: a second click can arrive before the pending state has rendered.
  const writing = useRef(false);
  const onScreen = useRef(true);
  useEffect(() => {
    onScreen.current = true;
    return () => {
      onScreen.current = false;
    };
  }, []);

  const open = (next: 'edit' | 'delete') => {
    setFailure(null);
    setDialog(next);
  };

  // A dialog with a write in flight stays open: its failure is shown there.
  const close = () => {
    if (!writing.current) setDialog(null);
  };

  const save = async (changes: UpdateCIRequest) => {
    if (Object.keys(changes).length === 0) return close();
    if (writing.current) return;
    writing.current = true;
    setFailure(null);
    try {
      await updateCI.mutateAsync({ id: ciId, data: changes });
    } catch (error) {
      setFailure(serverReason(error, 'The changes could not be saved.'));
      return;
    } finally {
      writing.current = false;
    }
    setDialog(null);
    showToast('Configuration item updated successfully', 'success');
    // The PUT response has no health or normalized fields: read the CI again.
    void queryClient.invalidateQueries({ queryKey: CI_QUERY_KEYS.detail(ciId) });
  };

  const remove = async () => {
    if (writing.current) return;
    writing.current = true;
    setFailure(null);
    try {
      await deleteCI.mutateAsync(ciId);
    } catch (error) {
      setFailure(serverReason(error, 'The configuration item could not be deleted.'));
      writing.current = false;
      return;
    }
    showToast('Configuration item deleted successfully', 'success');
    // The dialog does not block browser back or forward: whoever has left this CI stays where they went.
    if (onScreen.current) navigate('/cis');
  };

  const failureBanner = failure && (
    <Banner tone="danger" icon="warning">
      {failure}
    </Banner>
  );

  return (
    <div>
      <CIDetail
        ciId={ciId}
        onBack={() => navigate('/cis')}
        onEdit={() => open('edit')}
        onDelete={() => open('delete')}
      />

      <Dialog
        open={dialog === 'edit' && !!ci}
        onClose={close}
        aria-label="Edit Configuration Item"
        style={FORM_DIALOG}
      >
        {ci && (
          <>
            <CIForm
              inPlaceEdit
              ci={ci}
              onSubmit={save}
              onCancel={close}
              isSubmitting={updateCI.isPending}
            />
            {failureBanner && <div className="px-6 pb-6">{failureBanner}</div>}
          </>
        )}
      </Dialog>

      <ConfirmDialog
        open={dialog === 'delete'}
        title="Delete Configuration Item"
        tone="danger"
        confirmLabel={deleteCI.isPending ? 'Deleting...' : 'Delete'}
        onConfirm={() => void remove()}
        onCancel={close}
        body={
          <div className="space-y-3">
            <Banner tone="warning" icon="warning">
              This action cannot be undone. All relationships and data associated with this CI will be lost.
            </Banner>
            <p>
              Are you sure you want to delete <strong>{ci?.name}</strong>?
            </p>
            {failureBanner}
          </div>
        }
      />
    </div>
  );
};

/**
 * CIDetail Page
 * Displays detailed information about a specific Configuration Item
 */
export const CIDetailPage: React.FC = () => {
  const { ciId } = useParams<{ ciId: string }>();

  if (!ciId) {
    return (
      <div>
        <ErrorBanner message="Invalid CI ID" />
      </div>
    );
  }

  // Keyed: an open dialog and its typed values never carry over to another CI (browser back and forward).
  return <CIDetailScreen key={ciId} ciId={ciId} />;
};

export default CIDetailPage;
