import { useCallback, useState } from 'react';
import { Button } from '@image-web-convert/ui';
import type { LocalConversionFile } from '../conversionController';

export function PendingFileCard({
    item,
    disabled,
    removeId,
    onRemove,
}: {
    item: LocalConversionFile;
    disabled: boolean;
    removeId: string;
    onRemove: () => void;
}) {
    // Only a name that needs scrolling adds a stop to the keyboard sequence.
    const [scrollable, setScrollable] = useState(true);
    const observeFilename = useCallback((element: HTMLDivElement | null) => {
        if (!element || typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(() => {
            setScrollable(element.scrollWidth > element.clientWidth);
        });
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    return (
        <li className="flex w-55 max-w-full min-w-0 flex-col gap-3 rounded-xl border border-border bg-muted p-4">
            <Preview key={item.previewUrl ?? 'missing'} item={item} />
            <div
                ref={observeFilename}
                tabIndex={scrollable ? 0 : undefined}
                role={scrollable ? 'region' : undefined}
                aria-label={
                    scrollable ? `Filename: ${item.file.name}` : undefined
                }
                className="w-full overflow-x-auto whitespace-nowrap rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
                {item.file.name}
            </div>
            <Button
                id={removeId}
                variant="secondary"
                disabled={disabled}
                aria-label={`Remove ${item.file.name}`}
                onClick={onRemove}
            >
                Remove
            </Button>
        </li>
    );
}

function Preview({ item }: { item: LocalConversionFile }) {
    const [failed, setFailed] = useState(!item.previewUrl);
    const [fallbackFailed, setFallbackFailed] = useState(false);
    return (
        <div className="flex h-32 w-full flex-col items-center justify-center gap-1">
            {!fallbackFailed && (
                <img
                    src={
                        failed
                            ? '/image-preview-unavailable.svg'
                            : item.previewUrl
                    }
                    alt={failed ? '' : `Preview of ${item.file.name}`}
                    className={
                        failed
                            ? 'h-20 w-20 object-contain'
                            : 'h-full w-full object-contain'
                    }
                    onError={() =>
                        failed ? setFallbackFailed(true) : setFailed(true)
                    }
                />
            )}
            {failed && (
                <span className="text-sm text-muted-foreground">
                    Preview unavailable
                </span>
            )}
        </div>
    );
}
