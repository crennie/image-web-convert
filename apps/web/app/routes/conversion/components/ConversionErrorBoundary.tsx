import { Button } from '@image-web-convert/ui';
import { FallbackProps } from 'react-error-boundary';

export function ConversionErrorBoundary({
    error,
    resetErrorBoundary,
}: FallbackProps) {
    const message =
        error && typeof error === 'object' && 'message' in error
            ? error.message
            : error;
    return (
        <section className="surface-panel my-6">
            <div role="alert">
                <h1 className="text-2xl font-bold">Something went wrong</h1>
                {typeof message === 'string' && (
                    <p className="mt-2 text-foreground">{message}</p>
                )}
            </div>
            <Button
                variant="primary"
                className="mt-4"
                onClick={resetErrorBoundary}
            >
                Try again
            </Button>
        </section>
    );
}
