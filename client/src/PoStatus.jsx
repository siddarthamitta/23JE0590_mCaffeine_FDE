const statusLabels = {
  DRAFT: 'Draft',
  SUBMITTED: 'Submitted',
  REJECTED: 'Rejected',
  APPROVED: 'Approved',
};

export default function PoStatus({ status }) {
  return (
    <span className={`po-status po-status--${status.toLowerCase()}`}>
      {statusLabels[status] ?? status}
    </span>
  );
}
