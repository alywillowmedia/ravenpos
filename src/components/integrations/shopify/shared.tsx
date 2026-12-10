import type { ReactNode } from 'react';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Modal, ModalFooter } from '../../ui/Modal';
import { SectionHeader } from '../../ui/SectionHeader';

export function ActionError({ message }: { message: string | null }) {
    if (!message) return null;
    return (
        <p role="alert" className="mt-3 rounded-lg bg-[var(--color-danger-bg)] px-3 py-2 text-sm text-[var(--color-danger)]">
            {message}
        </p>
    );
}

export function Notice({ children, tone = 'info' }: { children: ReactNode; tone?: 'info' | 'warning' | 'success' }) {
    const tones = {
        info: 'bg-[var(--color-info-bg)] text-[var(--color-foreground)]',
        warning: 'bg-[var(--color-warning-bg)] text-[var(--color-foreground)]',
        success: 'bg-[var(--color-success-bg)] text-[var(--color-foreground)]',
    };
    return <div className={`mt-3 rounded-lg px-3 py-2 text-sm ${tones[tone]}`}>{children}</div>;
}

export function Section({
    id,
    title,
    description,
    actions,
    children,
}: {
    id?: string;
    title: string;
    description?: ReactNode;
    actions?: ReactNode;
    children: ReactNode;
}) {
    return (
        <section id={id} aria-label={title}>
            <Card>
                <SectionHeader title={title} description={description} actions={actions} />
                <div className="mt-4">{children}</div>
            </Card>
        </section>
    );
}

export function Fact({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div className="min-w-0">
            <dt className="text-xs font-medium uppercase tracking-wide text-[var(--color-muted)]">{label}</dt>
            <dd className="mt-0.5 break-words text-sm text-[var(--color-foreground)]">{children}</dd>
        </div>
    );
}

/** A confirmation that repeats the numbers it confirms. */
export function ConfirmDialog({
    isOpen,
    title,
    lines,
    confirmLabel,
    onConfirm,
    onCancel,
    isBusy,
    danger = false,
    confirmDisabled = false,
    children,
}: {
    isOpen: boolean;
    title: string;
    lines: string[];
    confirmLabel: string;
    onConfirm: () => void;
    onCancel: () => void;
    isBusy: boolean;
    danger?: boolean;
    confirmDisabled?: boolean;
    children?: ReactNode;
}) {
    return (
        <Modal isOpen={isOpen} onClose={isBusy ? () => undefined : onCancel} title={title} size="md" closeOnOverlayClick={!isBusy}>
            <ul className="space-y-1.5 text-sm text-[var(--color-foreground)]">
                {lines.map((line) => (
                    <li key={line}>{line}</li>
                ))}
            </ul>
            {children}
            <ModalFooter className="flex-wrap">
                <Button variant="secondary" onClick={onCancel} disabled={isBusy}>
                    Cancel
                </Button>
                <Button variant={danger ? 'danger' : 'primary'} onClick={onConfirm} isLoading={isBusy} disabled={isBusy || confirmDisabled}>
                    {confirmLabel}
                </Button>
            </ModalFooter>
        </Modal>
    );
}

