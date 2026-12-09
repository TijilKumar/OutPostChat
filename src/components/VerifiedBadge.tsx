import React, { useId } from 'react';
import type { PublicUser } from '../types';

export function isOfficialAccount(
  user?: Pick<PublicUser, 'username' | 'role' | 'isVerifiedBot'> | null
): boolean {
  if (!user) return false;
  return Boolean(
    user.isVerifiedBot || user.username === 'blaze' || user.role === 'SUPER_ADMIN'
  );
}

export function isVerifiedAccount(
  user?: Pick<PublicUser, 'username' | 'role' | 'isVerifiedBot' | 'isVerified'> | null
): boolean {
  if (!user) return false;
  return Boolean(isOfficialAccount(user) || user.isVerified);
}

interface VerifiedBadgeProps {
  user?: Pick<PublicUser, 'username' | 'role' | 'isVerifiedBot' | 'isVerified'> | null;
  inverted?: boolean;
  size?: 'sm' | 'md';
  className?: string;
}

export const VerifiedBadge: React.FC<VerifiedBadgeProps> = ({
  user,
  inverted = false,
  size = 'sm',
  className = '',
}) => {
  const gradId = useId();
  if (!isVerifiedAccount(user)) return null;

  const isOfficial = isOfficialAccount(user);
  const title = user?.isVerifiedBot
    ? 'Official Verified Bot'
    : isOfficial
    ? 'Verified Admin'
    : 'Verified Member';
  const dim = size === 'md' ? 'w-[18px] h-[18px]' : 'w-4 h-4';

  return (
    <span
      title={title}
      aria-label={title}
      className={`inline-flex items-center justify-center shrink-0 ${
        isOfficial ? 'drop-shadow-[0_1px_4px_rgba(245,158,11,0.35)]' : ''
      } ${className}`}
    >
      <svg viewBox="0 0 24 24" className={dim} aria-hidden="true">
        {isOfficial && (
          <defs>
            <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#FDE047" />
              <stop offset="50%" stopColor="#F59E0B" />
              <stop offset="100%" stopColor="#D97706" />
            </linearGradient>
          </defs>
        )}
        <path
          fill={isOfficial ? `url(#${gradId})` : inverted ? '#FFFFFF' : '#4EA4F6'}
          d="M22.5 12.5c0-1.58-.875-2.95-2.148-3.6.154-.435.238-.905.238-1.4 0-2.21-1.71-3.998-3.818-3.998-.47 0-.92.084-1.336.25C14.818 2.415 13.51 1.5 12 1.5s-2.816.917-3.437 2.25c-.415-.165-.866-.25-1.336-.25-2.11 0-3.818 1.79-3.818 4 0 .494.083.964.237 1.4-1.272.65-2.147 2.018-2.147 3.6 0 1.495.782 2.798 1.942 3.486-.02.17-.032.34-.032.514 0 2.21 1.708 4 3.818 4 .47 0 .92-.086 1.335-.25.62 1.334 1.926 2.25 3.437 2.25 1.512 0 2.818-.916 3.437-2.25.415.163.865.248 1.336.248 2.11 0 3.818-1.79 3.818-4 0-.174-.012-.344-.033-.513 1.158-.687 1.943-1.99 1.943-3.484z"
        />
        <path
          fill={isOfficial ? '#FFFFFF' : inverted ? '#3390EC' : '#FFFFFF'}
          d="M10.45 15.85a.9.9 0 0 1-.636-.264l-2.6-2.6a.9.9 0 1 1 1.272-1.272l1.964 1.963 4.664-4.663a.9.9 0 1 1 1.272 1.272l-5.3 5.3a.9.9 0 0 1-.636.264z"
        />
      </svg>
    </span>
  );
};
