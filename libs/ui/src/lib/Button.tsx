import { ButtonHTMLAttributes, forwardRef, ReactNode } from 'react';
import { cn } from './utils';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
    children: ReactNode;
    variant?: 'primary' | 'secondary' | 'ghost';
}

export function getButtonStyles({
    variant = 'primary',
    className = '',
}: {
    variant: ButtonProps['variant'];
    className?: string;
}) {
    return cn(
        'inline-flex min-h-11 items-center justify-center gap-2 text-base font-semibold leading-snug rounded-xl decoration-0 cursor-pointer border border-transparent motion-safe:transition-[background-color,filter] motion-safe:duration-150',
        variant === 'primary'
            ? 'py-3 px-8 bg-primary text-primary-foreground shadow-sm hover:brightness-95 active:brightness-90'
            : null,
        variant === 'secondary'
            ? 'py-3 px-8 border-control-border bg-secondary text-secondary-foreground shadow-sm hover:brightness-95 active:brightness-90'
            : null,
        variant === 'ghost'
            ? 'bg-transparent text-foreground shadow-none hover:bg-muted active:bg-secondary'
            : null,
        'disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:border-border disabled:shadow-none disabled:brightness-100',
        className,
    );
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
    function Button(
        {
            children,
            variant,
            className,
            disabled,
            type = 'button',
            ...props
        }: ButtonProps,
        ref,
    ) {
        return (
            <button
                ref={ref}
                type={type}
                disabled={disabled}
                aria-disabled={disabled || undefined}
                className={getButtonStyles({ variant, className })}
                {...props}
            >
                {children}
            </button>
        );
    },
);

export default Button;
