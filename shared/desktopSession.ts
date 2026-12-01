/** Existing Firebase session, verified by the desktop approval API before delivery. */
export interface DesktopSession {
  uid: string;
  idToken: string;
  refreshToken: string;
  expiresAt: number;
}
