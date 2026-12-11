import { createPortal } from 'react-dom';
import {
    useEffect,
    useId,
    useLayoutEffect,
    useRef,
    useState,
    type ReactNode,
} from 'react';
import {
    FaCheckCircle,
    FaExclamationCircle,
    FaClock,
    FaSpinner,
} from 'react-icons/fa';

export function StatusHelp({
    children,
    help,
    tone = 'waiting',
}: {
    children: ReactNode;
    help: string;
    tone?: 'success' | 'warning' | 'busy' | 'waiting';
}) {
    const id = useId();
    const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
        undefined,
    );
    const trigger = useRef<HTMLButtonElement>(null);
    const tooltip = useRef<HTMLSpanElement>(null);
    const [open, setOpen] = useState(false);
    const hide = () => {
        if (!open) return;
        clearTimeout(hideTimer.current);
        hideTimer.current = setTimeout(() => {
            if (document.activeElement !== trigger.current) setOpen(false);
        }, 150);
    };
    useLayoutEffect(() => {
        const anchor = trigger.current;
        const bubble = tooltip.current;
        if (!open || !anchor || !bubble) return;

        const position = () => {
            const rect = anchor.getBoundingClientRect();
            const { width, height } = bubble.getBoundingClientRect();
            const margin = 8;
            const gap = 4;
            const below = rect.bottom + gap;
            const maxTop =
                document.documentElement.clientHeight - height - margin;
            const maxLeft =
                document.documentElement.clientWidth - width - margin;
            const top = below <= maxTop ? below : rect.top - height - gap;
            bubble.style.top = `${Math.max(margin, Math.min(top, maxTop))}px`;
            bubble.style.left = `${Math.max(margin, Math.min(rect.left, maxLeft))}px`;
        };
        const dismissOrReposition = (event: Event) => {
            if (event.target instanceof Node && bubble.contains(event.target))
                return;
            if (document.activeElement === anchor) position();
            else setOpen(false);
        };
        position();
        window.addEventListener('scroll', dismissOrReposition, true);
        window.addEventListener('resize', dismissOrReposition);
        return () => {
            window.removeEventListener('scroll', dismissOrReposition, true);
            window.removeEventListener('resize', dismissOrReposition);
        };
    }, [open, help]);
    useEffect(() => {
        if (!open) return;
        const dismissOnEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false);
        };
        const dismissOutside = (event: PointerEvent) => {
            if (
                event.target instanceof Node &&
                !trigger.current?.contains(event.target) &&
                !tooltip.current?.contains(event.target)
            )
                setOpen(false);
        };
        document.addEventListener('keydown', dismissOnEscape);
        document.addEventListener('pointerdown', dismissOutside);
        return () => {
            clearTimeout(hideTimer.current);
            document.removeEventListener('keydown', dismissOnEscape);
            document.removeEventListener('pointerdown', dismissOutside);
        };
    }, [open]);
    const show = () => {
        clearTimeout(hideTimer.current);
        setOpen(true);
    };
    const Icon =
        tone === 'success'
            ? FaCheckCircle
            : tone === 'warning'
              ? FaExclamationCircle
              : tone === 'busy'
                ? FaSpinner
                : FaClock;
    return (
        <span
            className="relative inline-flex max-w-full"
            onMouseEnter={show}
            onMouseLeave={hide}
        >
            <button
                ref={trigger}
                type="button"
                aria-describedby={open ? id : undefined}
                className="inline-flex min-h-7 max-w-full cursor-help items-center gap-2 rounded-sm text-left underline decoration-dotted underline-offset-4 hover:decoration-solid"
                onFocus={show}
                onBlur={() => setOpen(false)}
                onClick={show}
            >
                <Icon
                    aria-hidden="true"
                    className={`size-3.5 shrink-0 ${tone === 'busy' ? 'motion-safe:animate-spin' : tone === 'success' ? 'text-primary' : tone === 'warning' ? 'text-destructive' : 'text-muted-foreground'}`}
                />
                <span className="min-w-0 wrap-anywhere">{children}</span>
            </button>
            {open &&
                createPortal(
                    <span
                        id={id}
                        ref={tooltip}
                        role="tooltip"
                        onMouseEnter={() => clearTimeout(hideTimer.current)}
                        onMouseLeave={hide}
                        className="fixed top-0 left-0 z-50 max-h-[calc(100dvh-1rem)] w-64 max-w-[calc(100%-1rem)] overflow-auto rounded-lg border border-surface bg-foreground p-3 text-sm font-normal text-surface shadow-lg"
                    >
                        {help}
                    </span>,
                    document.body,
                )}
        </span>
    );
}
