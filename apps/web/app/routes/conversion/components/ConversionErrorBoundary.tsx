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
        <div role="alert">
            <p>Something went wrong:</p>
            {typeof message === 'string' && (
                <div className="text-lg text-destructive">{message}</div>
            )}
            <Button
                variant="primary"
                className="mt-4"
                onClick={resetErrorBoundary}
            >
                Try again
            </Button>
        </div>
    );
}
