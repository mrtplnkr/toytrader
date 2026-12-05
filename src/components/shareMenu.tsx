import { faFacebook, faFacebookMessenger, faInstagram, faWhatsapp } from "@fortawesome/free-brands-svg-icons";
import { faEllipsis, faLink, faXmark, IconDefinition } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { Store } from "react-notifications-component";

interface Props {
    url: string;
    text: string;
    onClose: () => void;
}

const isMobile = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

function toast(title: string, message: string) {
    Store.addNotification({
        title,
        message,
        type: "success",
        insert: "top",
        container: "top-right",
        animationIn: ["animate__animated", "animate__fadeIn"],
        animationOut: ["animate__animated", "animate__fadeOut"],
        dismiss: { duration: 4000 },
    });
}

// Pick-your-app share sheet for a toy link. Every option shares the same
// /viewToy/<id> URL, whose preview (title + toy photo) is served by
// functions/src/toyShareCard.ts no matter which app fetches it.
function ShareMenu({ url, text, onClose }: Props) {
    const { t } = useTranslation();
    const canNativeShare = typeof navigator.share === 'function';

    const copyLink = async () => {
        try {
            await navigator.clipboard.writeText(url);
            return true;
        } catch {
            return false;
        }
    };

    const nativeShare = async () => {
        try {
            await navigator.share({ title: text, text, url });
        } catch {
            // Dismissed by the user - nothing to do.
        }
    };

    const open = (href: string) => { window.open(href, '_blank', 'noopener,noreferrer'); };

    // Facebook has no public "send to Messenger" web URL without a
    // registered Facebook app id, and Instagram has no web share URL at
    // all - so on a phone both hand off to the app itself (Messenger's
    // deep link / the OS share sheet, which lists Instagram), and on a
    // desktop the link is copied and the site opened to paste it into.
    const options: { key: string, icon: IconDefinition, color: string, run: () => void | Promise<void> }[] = [
        {
            key: 'facebook', icon: faFacebook, color: '#1877F2',
            run: () => open(`https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(url)}&quote=${encodeURIComponent(text)}`),
        },
        {
            key: 'messenger', icon: faFacebookMessenger, color: '#0084FF',
            run: async () => {
                if (isMobile()) {
                    window.location.href = `fb-messenger://share/?link=${encodeURIComponent(url)}`;
                    return;
                }
                if (await copyLink()) toast(t('share:copiedTitle'), t('share:pasteInMessenger'));
                open('https://www.messenger.com/');
            },
        },
        {
            key: 'instagram', icon: faInstagram, color: '#E1306C',
            run: async () => {
                if (isMobile() && canNativeShare) {
                    await nativeShare();
                    return;
                }
                if (await copyLink()) toast(t('share:copiedTitle'), t('share:pasteInInstagram'));
                open('https://www.instagram.com/direct/inbox/');
            },
        },
        {
            key: 'whatsapp', icon: faWhatsapp, color: '#25D366',
            run: () => open(`https://wa.me/?text=${encodeURIComponent(`${text} ${url}`)}`),
        },
        {
            key: 'copy', icon: faLink, color: 'var(--color-text-dim)',
            run: async () => {
                if (await copyLink()) toast(t('share:copiedTitle'), t('share:copiedBody'));
            },
        },
        ...(canNativeShare ? [{
            key: 'more', icon: faEllipsis, color: 'var(--color-text-dim)',
            run: nativeShare,
        }] : []),
    ];

    const stop = (e: MouseEvent) => e.stopPropagation();

    return (
        <div className="fixed inset-0 z-[1000] flex items-end sm:items-center justify-center bg-bg/80 backdrop-blur-sm"
            onClick={(e) => { stop(e); onClose(); }}>
            <div className="card w-full sm:w-auto sm:min-w-[340px] p-4 pb-6 flex flex-col gap-3" onClick={stop}>
                <div className="flex items-center justify-between">
                    <h3 className="m-0">{t('share:title')}</h3>
                    <button className="p-1" onClick={onClose} title={t('item:close')}>
                        <FontAwesomeIcon icon={faXmark} />
                    </button>
                </div>
                <div className="grid grid-cols-3 gap-3">
                    {options.map((o) =>
                        <button key={o.key}
                            className="flex flex-col items-center gap-1 p-2 rounded-lg hover:bg-surface-raised"
                            onClick={async () => { await o.run(); onClose(); }}>
                            <FontAwesomeIcon icon={o.icon} size="2x" style={{ color: o.color }} />
                            <span className="text-[0.8em]">{t(`share:${o.key}`)}</span>
                        </button>)}
                </div>
            </div>
        </div>
    );
}

export default ShareMenu;
