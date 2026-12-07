import React from 'react';

// Authentic Telegram Peer Avatar Gradients (Red, Orange, Violet, Green, Cyan, Blue, Pink)
const GRADIENTS = [
  'from-[#FF845E] to-[#D45246]',
  'from-[#FEBB5B] to-[#F68136]',
  'from-[#B694F9] to-[#6C61DF]',
  'from-[#9AD164] to-[#46BA43]',
  'from-[#53EDD6] to-[#28A8B8]',
  'from-[#5CAFFA] to-[#408ACF]',
  'from-[#FF8AAC] to-[#D95574]',
];

function pickGradient(seed: string): string {
  let sum = 0;
  for (let i = 0; i < seed.length; i++) {
    sum = (sum + seed.charCodeAt(i)) % GRADIENTS.length;
  }
  return GRADIENTS[sum];
}

interface AvatarProps {
  username: string;
  displayName: string;
  avatarUrl?: string | null;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  online?: boolean;
  ringClass?: string;
}

const SIZE_MAP = {
  xs: 'w-8 h-8 text-[11px]',
  sm: 'w-9 h-9 text-xs',
  md: 'w-[48px] h-[48px] text-[15px]',
  lg: 'w-14 h-14 text-base',
  xl: 'w-20 h-20 text-2xl',
};

export const Avatar: React.FC<AvatarProps> = ({
  username,
  displayName,
  avatarUrl,
  size = 'md',
  online,
  ringClass = 'ring-[var(--tg-sidebar)]',
}) => {
  const initials = (displayName || username || '?')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');

  return (
    <div className={`relative shrink-0 ${SIZE_MAP[size]}`}>
      {avatarUrl ? (
        <img
          src={avatarUrl}
          alt={displayName}
          draggable={false}
          onContextMenu={(e) => e.preventDefault()}
          className="w-full h-full rounded-full object-cover ring-1 ring-black/10 dark:ring-white/10"
        />
      ) : (
        <div
          className={`w-full h-full rounded-full bg-gradient-to-b ${pickGradient(
            username
          )} flex items-center justify-center font-semibold text-white select-none shadow-sm tracking-tight`}
        >
          {initials}
        </div>
      )}
      {online && (
        <span
          className={`absolute bottom-0 right-0 block rounded-full ring-2 ${ringClass} ${
            size === 'xs' || size === 'sm' ? 'w-2.5 h-2.5' : 'w-3 h-3'
          } bg-[#4DCD5E]`}
        />
      )}
    </div>
  );
};
