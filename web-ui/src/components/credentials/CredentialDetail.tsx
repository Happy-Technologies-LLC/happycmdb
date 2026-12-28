import React from 'react';
import { Badge, Button, FieldList, SectionHeading, Separator, Tag } from '@happy-technologies/design-system';
import { RequirePermission } from '@/components/common/RequirePermission';
import type { UnifiedCredential } from '@/services/credential.service';
import { formatProtocol } from '@/lib/credential-display';
import { useDateFormatter } from '../../lib/format-date';

interface CredentialDetailProps {
  credential: UnifiedCredential;
  usageCount?: number;
  onEdit: () => void;
  onDelete: () => void;
  onTest?: () => void;
}

export const CredentialDetail: React.FC<CredentialDetailProps> = ({
  credential,
  usageCount,
  onEdit,
  onDelete,
  onTest,
}) => {
  const dates = useDateFormatter();

  const formatDate = (date?: string | Date) => {
    const dateObj = date ? new Date(date) : null;
    return dateObj && !Number.isNaN(dateObj.getTime()) ? dates.dateTime(dateObj) : null;
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <SectionHeading level={3} className="mb-1">
            {credential.name}
          </SectionHeading>
          {credential.description && (
            <p className="text-[var(--hh-text-muted)]">{credential.description}</p>
          )}
        </div>
        <RequirePermission permission="write">
          <div className="flex gap-2">
            {onTest && (
              <Button variant="secondary" icon="test-tube" onClick={onTest}>
                Test
              </Button>
            )}
            <Button variant="secondary" icon="pencil-simple" onClick={onEdit}>
              Edit
            </Button>
            <Button variant="danger" icon="trash" onClick={onDelete}>
              Delete
            </Button>
          </div>
        </RequirePermission>
      </div>

      <Separator />

      {/* Basic Info */}
      <FieldList
        className="md:grid-cols-2 lg:grid-cols-2"
        fields={[
          ['Protocol', <Badge variant="info">{formatProtocol(credential.protocol)}</Badge>],
          [
            'Usage',
            typeof usageCount === 'number'
              ? `Used by ${usageCount} discovery definition${usageCount !== 1 ? 's' : ''}`
              : '-',
          ],
        ]}
      />

      <Separator />

      {/* Credential Details */}
      <div>
        <SectionHeading level={3}>Credential Details</SectionHeading>
        <p className="text-sm text-[var(--hh-text-muted)]">Stored values are encrypted and never shown.</p>
      </div>

      <Separator />

      {/* Tags */}
      {credential.tags && credential.tags.length > 0 && (
        <>
          <div>
            <SectionHeading level={4} className="mb-2">
              Tags
            </SectionHeading>
            <div className="flex flex-wrap gap-2">
              {credential.tags.map((tag: string) => (
                <Tag key={tag}>{tag}</Tag>
              ))}
            </div>
          </div>
          <Separator />
        </>
      )}

      {/* Metadata */}
      <FieldList
        className="md:grid-cols-2 lg:grid-cols-2"
        fields={[
          ['Created by', credential.created_by],
          ['Created', formatDate(credential.created_at)],
          ['Last updated', formatDate(credential.updated_at)],
        ]}
      />
    </div>
  );
};

export default CredentialDetail;
