import { render } from 'preact';
import { installRussianValidation } from './locale.js';
import { ProfilePanel } from './profile-panel';

installRussianValidation();
const callback = new URL(location.href);
const hash = new URLSearchParams(callback.hash.slice(1));
// Secure email change sends two links. The first redirects without a session.
const confirmOtherEmail = [hash, callback.searchParams].some(params =>
  params.get('message')?.startsWith('Confirmation link accepted. Please proceed to confirm link sent to the other email'));
const passwordLink = ['invite', 'recovery'].includes(hash.get('type') || '');
const invalid =
  [hash, callback.searchParams].some((params) => params.has('error') || params.has('error_description')) ||
  callback.searchParams.has('code') || callback.searchParams.has('token_hash');

const account = document.getElementById('account')!;
account.replaceChildren();
render(<ProfilePanel callback={{ confirmOtherEmail, passwordLink, invalid }} />, account);
