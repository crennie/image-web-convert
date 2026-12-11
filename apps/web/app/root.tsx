import {
    Links,
    Meta,
    Outlet,
    Scripts,
    ScrollRestoration,
    type MetaFunction,
    type LinksFunction,
    isRouteErrorResponse,
    useLocation,
} from 'react-router';
import { useEffect, useRef } from 'react';
import { Nav, SessionProvider } from '@image-web-convert/ui';
import '../styles.css';
import { ParticleBackground } from './components/ParticleBackground';

export function ErrorBoundary({ error }: { error: unknown }) {
    const notFound = isRouteErrorResponse(error) && error.status === 404;
    return (
        <main
            id="main-content"
            tabIndex={-1}
            className="mx-auto max-w-2xl px-6 py-16"
        >
            <div role="alert">
                <h1 className="mb-2 text-2xl font-bold">
                    {notFound ? 'Page not found' : 'Something went wrong'}
                </h1>
                <p>
                    {notFound
                        ? 'Check the address and try again.'
                        : 'Please try again later.'}
                </p>
            </div>
        </main>
    );
}

export const meta: MetaFunction = () => [
    {
        title: 'Image Web Converter',
    },
];

export const links: LinksFunction = () => [
    { rel: 'icon', href: '/favicon.ico', sizes: '16x16 32x32 48x48' },
    { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' },
];

export function Layout({ children }: { children: React.ReactNode }) {
    const { pathname } = useLocation();
    const previousPath = useRef(pathname);
    useEffect(() => {
        if (previousPath.current !== pathname) {
            document
                .getElementById('main-content')
                ?.focus({ preventScroll: true });
            previousPath.current = pathname;
        }
    }, [pathname]);
    // HydratedRouter does not retain ServerRouter's nonce in its framework
    // context, so pass the SSR document nonce to its inline script components.
    const nonce =
        typeof document === 'undefined'
            ? undefined
            : document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce;
    return (
        <html lang="en">
            <head>
                <meta charSet="utf-8" />
                <meta name="color-scheme" content="light dark" />
                <meta
                    name="viewport"
                    content="width=device-width, initial-scale=1"
                />
                <Meta />
                <Links />
            </head>
            <body className="body-background text-foreground min-h-screen">
                <ParticleBackground />
                <div className="site-content">
                    <a
                        className="skip-link"
                        href="#main-content"
                        onClick={(event) => {
                            const main =
                                document.getElementById('main-content');
                            if (
                                !main ||
                                event.ctrlKey ||
                                event.metaKey ||
                                event.shiftKey ||
                                event.altKey
                            )
                                return;
                            // Native hash navigation would add a history entry
                            // without the router index used by the batch guard.
                            event.preventDefault();
                            main.focus({ preventScroll: true });
                            main.scrollIntoView({ block: 'start' });
                        }}
                    >
                        Skip to main content
                    </a>
                    <Nav className="min-h-[4.0625rem]" />
                    <SessionProvider>{children}</SessionProvider>
                </div>
                <ScrollRestoration nonce={nonce} />
                <Scripts nonce={nonce} />
            </body>
        </html>
    );
}

export default function App() {
    return <Outlet />;
}
