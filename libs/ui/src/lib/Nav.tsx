import { cn } from './utils';
import NavButton from './NavButton';

interface NavProps {
    className?: string;
}
export function Nav({ className }: NavProps) {
    return (
        <nav
            className={cn(
                'navbar-background',
                'sticky top-0 z-50 w-full border-b border-border',
                'px-4 sm:px-6 flex justify-between items-center',
                className,
            )}
        >
            <NavButton
                href="/"
                aria-label="Image Web Converter home"
                variant="ghost"
                className="gap-2 px-2 sm:gap-3"
            >
                <img
                    className="h-10 w-10 shrink-0 object-contain"
                    src="/logo.svg"
                    width={40}
                    height={40}
                    alt=""
                />
                <span className="text-base sm:text-lg font-semibold tracking-tight">
                    Image Web Converter
                </span>
            </NavButton>
        </nav>
    );
}

export default Nav;
