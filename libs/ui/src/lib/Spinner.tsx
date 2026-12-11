import { cn } from './utils';

interface SpinnerProps {
    className?: string;
    label?: string;
}

export function Spinner({ className, label = 'Loading' }: SpinnerProps) {
    return (
        <span
            role="status"
            aria-label={label}
            className="inline-flex items-center"
        >
            <span
                className={cn(
                    'inline-block size-6 shrink-0 rounded-full border-[3px] border-current border-t-transparent text-muted-foreground motion-safe:animate-spin',
                    className,
                )}
            />
            <span className="sr-only">{label}</span>
        </span>
    );
}

export default Spinner;
