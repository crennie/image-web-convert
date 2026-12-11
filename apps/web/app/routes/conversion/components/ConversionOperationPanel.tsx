import { useEffect, useRef, useState } from 'react';
import {
    Button,
    FILE_UPLOAD_CONFIG,
    PageLayout,
    SessionProvider,
    useFileItems,
} from '@image-web-convert/ui';
import type { OutputMimeType } from '@image-web-convert/schemas';
import { ErrorBoundary } from 'react-error-boundary';
import { FaSpinner } from 'react-icons/fa';
import { ConversionErrorBoundary } from './ConversionErrorBoundary';
import { useConversionOperation } from '../hooks/useConversionOperation';
import { BatchNavigationGuard } from './BatchNavigationGuard';
import { isTerminal } from '../conversionViewModel';
import { ConversionSelection } from './ConversionSelection';
import { ConversionOperationStatus } from './ConversionOperationStatus';

function ConversionBatch({
    freshBatch,
    onNewBatch,
}: {
    freshBatch: boolean;
    onNewBatch: () => void;
}) {
    const workflow = useConversionOperation();
    const { state } = workflow;
    const selection = useFileItems({
        config: {
            ...FILE_UPLOAD_CONFIG,
            sessionImageConfig:
                workflow.imageConfig ?? FILE_UPLOAD_CONFIG.sessionImageConfig,
        },
    });
    const [mime, setMime] = useState<OutputMimeType>('image/webp');
    const heading = useRef<HTMLHeadingElement>(null);
    const awaitingOperation = state.submitted && !state.operation;
    useEffect(() => {
        // The submit control disappears. Keep focus with the batch unless the
        // user has already moved to another control while creation was pending.
        if (state.submitted && document.activeElement === document.body)
            heading.current?.focus();
    }, [state.submitted, awaitingOperation]);
    return (
        <div
            className={`my-6 flex flex-col gap-4 ${awaitingOperation ? 'surface-panel' : ''}`}
        >
            {!state.submitted && (
                <ConversionSelection
                    focusHeading={freshBatch}
                    items={selection.items}
                    errors={selection.selectionErrors}
                    onDismissError={selection.dismissError}
                    onClearErrors={selection.clearErrors}
                    disabled={!state.connected || state.creating}
                    outputMime={mime}
                    onMime={setMime}
                    onAdd={selection.addItems}
                    onRemove={selection.removeItem}
                    onSubmit={() => void workflow.submit(selection.items, mime)}
                />
            )}
            {awaitingOperation && (
                <>
                    <h1
                        ref={heading}
                        tabIndex={-1}
                        className="text-2xl font-bold"
                    >
                        Image conversion
                    </h1>
                    <BatchNavigationGuard active onLeave={workflow.leave} />
                </>
            )}
            {awaitingOperation && state.creating && (
                <p role="status" className="flex items-center gap-2">
                    <FaSpinner
                        aria-hidden="true"
                        className="size-4 text-primary motion-safe:animate-spin"
                    />
                    Creating conversion batch…
                </p>
            )}
            {Object.entries(state.errors).map(
                ([category, message]) =>
                    message && (
                        <p role="alert" key={category}>
                            {message}
                        </p>
                    ),
            )}
            {(state.errors.creation || state.errors.session) &&
                !state.errors.access &&
                !state.creationRejected && (
                    <Button
                        className="self-start"
                        disabled={!state.connected || state.creating}
                        onClick={() =>
                            void workflow.submit(selection.items, mime)
                        }
                    >
                        Retry batch creation
                    </Button>
                )}
            {state.operation && (
                <ConversionOperationStatus
                    {...state}
                    headingRef={heading}
                    onLeave={workflow.leave}
                    operation={state.operation}
                    localFiles={selection.items}
                    onNewBatch={
                        isTerminal(state.operation) ? onNewBatch : undefined
                    }
                    onRetry={(id) => void workflow.retryUpload(id)}
                    onCancel={() => void workflow.cancel()}
                    onDownload={(result) => void workflow.download(result)}
                />
            )}
            {!state.operation &&
                (state.errors.access || state.creationRejected) && (
                    <Button
                        variant="ghost"
                        className="self-start px-2 underline-offset-4 hover:underline"
                        onClick={onNewBatch}
                    >
                        Start new batch
                    </Button>
                )}
        </div>
    );
}

export default function ConversionOperationPanel() {
    const [batch, setBatch] = useState(0);
    // A new provider instance guarantees a fresh session without changing the
    // existing cached startSession contract. Retries retain this same boundary.
    return (
        <PageLayout>
            <ErrorBoundary
                key={batch}
                fallbackRender={(props) => (
                    <ConversionErrorBoundary
                        {...props}
                        error={
                            new Error(
                                'Unable to display this batch. Please try a new batch.',
                            )
                        }
                    />
                )}
                onReset={() => setBatch((value) => value + 1)}
            >
                <SessionProvider>
                    <ConversionBatch
                        freshBatch={batch > 0}
                        onNewBatch={() => setBatch((value) => value + 1)}
                    />
                </SessionProvider>
            </ErrorBoundary>
        </PageLayout>
    );
}
