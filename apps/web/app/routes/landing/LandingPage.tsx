'use client';

import { NavButton, PageLayout, useSession } from '@image-web-convert/ui';
import { UI_SETTINGS_DISPLAY, UiSettingsDisplay } from '../../ui.config';
import { useEffect } from 'react';

interface LandingPageProps {
    SettingsDisplay?: UiSettingsDisplay;
}
export function LandingPage({
    SettingsDisplay = UI_SETTINGS_DISPLAY,
}: LandingPageProps) {
    const { clearSession } = useSession();

    // On page mount, ensure any existing session is cleared
    useEffect(() => {
        clearSession();
    }, [clearSession]);

    return (
        <PageLayout>
            <div className="flex flex-col gap-10 items-center justify-center">
                <div className="mt-16 sm:mt-24 max-w-3xl text-center">
                    <h1 className="font-bold text-4xl sm:text-6xl tracking-tight">
                        Image Web Convert
                    </h1>
                    <p className="mt-5 text-xl sm:text-2xl font-medium text-secondary-foreground dark:text-primary">
                        Convert your images for web display
                    </p>
                    <p className="mt-5 leading-relaxed text-base sm:text-lg text-muted-foreground">
                        Strip metadata, compress, resize, and reformat your
                        pictures. Download the results individually or together
                        as a ZIP file.
                    </p>
                </div>
                <NavButton href="conversion" variant="primary">
                    Convert Files
                </NavButton>

                <section className="mt-6 w-full max-w-6xl flex flex-col gap-4">
                    <h2 className="font-bold text-xl">Conversion process</h2>
                    {/* eslint-disable-next-line jsx-a11y/no-redundant-roles -- Keep list semantics in WebKit when Tailwind removes the markers. */}
                    <ol role="list" className="grid gap-6 lg:grid-cols-3">
                        <li className="surface-panel">
                            <h3 className="mb-4 font-semibold text-lg text-primary">
                                Step 1. Choose your images
                            </h3>
                            <div>
                                Choose image files and an output format, then
                                select <strong>Start conversion</strong>.
                                <ul className="list-disc pl-4">
                                    <li>
                                        Supported images: <br />
                                        {SettingsDisplay.supportedExtensions.map(
                                            (ext, i) => (
                                                <span key={i}>
                                                    {i !== 0 ? ', ' : ''}
                                                    <em>{ext}</em>
                                                </span>
                                            ),
                                        )}
                                    </li>
                                    <li>
                                        Images cannot exceed{' '}
                                        {SettingsDisplay.maxFileSize}
                                    </li>
                                    <li>
                                        Sessions cannot upload more than{' '}
                                        {SettingsDisplay.maxTotalSize} of files
                                        at a time.
                                    </li>
                                </ul>
                            </div>
                        </li>
                        <li className="surface-panel">
                            <h3 className="mb-4 font-semibold text-lg text-primary">
                                Step 2. Follow conversion progress
                            </h3>
                            <div>
                                Your images are uploaded and automatically
                                processed:
                                <ul className="list-disc pl-4">
                                    <li>
                                        All personal and identifying metadata is
                                        removed.
                                    </li>
                                    <li>
                                        The color profile is normalized for
                                        consistent web display.
                                    </li>
                                    <li>
                                        Files are converted into your chosen
                                        output format(s).
                                    </li>
                                </ul>
                            </div>
                        </li>
                        <li className="surface-panel">
                            <h3 className="mb-4 font-semibold text-lg text-primary">
                                Step 3. Download your images
                            </h3>
                            <div>
                                Download your converted images directly.
                                <ul className="list-disc pl-4">
                                    <li>
                                        <strong>Important:</strong>
                                        &nbsp;Downloads are only available
                                        during your active session. If you
                                        leave, you'll need to re-upload and
                                        convert again.
                                    </li>
                                    <li>
                                        The server removes temporary copies
                                        after your session expires and any
                                        active processing or downloads finish.
                                    </li>
                                </ul>
                            </div>
                        </li>
                    </ol>
                </section>
            </div>
        </PageLayout>
    );
}

export default LandingPage;
