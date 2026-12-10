import { useState } from 'react';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import type { ShopifySync } from '../../../hooks/useShopifySync';
import { nextStage, rolloutStages, type Stage, type StageState } from '../../../lib/shopifySyncView';
import { ConnectStage } from './ConnectStage';
import { EnableOutcomePanel, EnableStage, type EnableOutcome } from './EnableStage';
import { PreviewStage, type LoadedPreview } from './PreviewStage';
import { LinkStage, SnapshotStage } from './SnapshotLinkStages';
import { Notice, Section } from './shared';
import { scrollToResume } from './sectionHelpers';

const BADGE: Record<StageState, { label: string; variant: 'success' | 'info' | 'default' }> = {
    done: { label: 'Done', variant: 'success' },
    current: { label: 'Next', variant: 'info' },
    locked: { label: 'Locked', variant: 'default' },
};

export function RolloutSection({ sync }: { sync: ShopifySync }) {
    const [preview, setPreview] = useState<LoadedPreview | null>(null);
    const [outcome, setOutcome] = useState<EnableOutcome | null>(null);

    const stages = rolloutStages(sync.status, { previewLoaded: preview !== null, snapshotCount: sync.snapshots.length });
    const next = nextStage(stages);
    const syncNote = stages[0].syncNote;

    const body = (stage: Stage) => {
        const open = stage.state !== 'locked';
        switch (stage.id) {
            case 'connect':
                return <ConnectStage sync={sync} />;
            case 'preview':
                return open ? <PreviewStage sync={sync} preview={preview} onPreview={setPreview} /> : null;
            case 'snapshot':
                return open ? <SnapshotStage sync={sync} /> : null;
            case 'link':
                return stage.state === 'current' ? <LinkStage sync={sync} preview={preview} onStale={() => setPreview(null)} /> : null;
            case 'pilot':
                return (
                    <>
                        {stage.state === 'current' && <EnableStage sync={sync} mode="pilot" onOutcome={setOutcome} />}
                        {outcome?.mode === 'pilot' && <EnableOutcomePanel sync={sync} outcome={outcome} onOutcome={setOutcome} />}
                    </>
                );
            case 'resume':
                return stage.state === 'current' ? (
                    <Button onClick={scrollToResume} className="mt-1">
                        Go to Resume sync
                    </Button>
                ) : null;
            case 'rest':
                return (
                    <>
                        {stage.state === 'current' && <EnableStage sync={sync} mode="rest" onOutcome={setOutcome} />}
                        {outcome?.mode === 'rest' && <EnableOutcomePanel sync={sync} outcome={outcome} onOutcome={setOutcome} />}
                    </>
                );
        }
    };

    return (
        <Section title="Rollout" description="Set up and turn on sync one step at a time. Each step unlocks when the one before it is done.">
            <p className="text-sm text-[var(--color-foreground)]">{syncNote}</p>
            {next && (
                <Notice>
                    Next step: <span className="font-semibold">{next.title}</span>. {next.reason}
                </Notice>
            )}
            <ol className="mt-4 space-y-3">
                {stages.map((stage, index) => (
                    <li key={stage.id} className={`rounded-xl border border-[var(--color-border)] p-4 ${stage.state === 'locked' ? 'opacity-70' : ''}`}>
                        <div className="flex flex-wrap items-center gap-2">
                            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--color-surface)] text-sm font-semibold text-[var(--color-foreground)]">
                                {index + 1}
                            </span>
                            <h3 className="text-base font-semibold text-[var(--color-foreground)]">{stage.title}</h3>
                            <Badge variant={BADGE[stage.state].variant} size="sm">
                                {BADGE[stage.state].label}
                            </Badge>
                        </div>
                        <p className="mt-2 text-sm text-[var(--color-muted)]">{stage.reason}</p>
                        {(stage.id === 'pilot' || stage.id === 'resume' || stage.id === 'rest') && (
                            <p className="mt-1 text-xs font-medium text-[var(--color-foreground)]">{stage.syncNote}</p>
                        )}
                        <div className="mt-2">{body(stage)}</div>
                    </li>
                ))}
            </ol>
        </Section>
    );
}
