/** Hotmail, Outlook, Live and MSN: the same inbox, which often puts the e-mails of the Studio in "Lixo Eletrônico". */
export const isMicrosoftMail = (email: string) => /@(?:hotmail|outlook|live|msn)\.[a-z]{2,}(?:\.[a-z]{2,})?$/i.test(email.trim());
