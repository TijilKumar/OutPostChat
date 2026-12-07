import React from 'react';

const GRADIENTS = [
  'from-sky-500 to-blue-600',
  'from-emerald-500 to-teal-600',
  'from-violet-500 to-purple-600',
  'from-rose-500 to-pink-600',
  'from-amber-500 to-orange-600',
  'from-cyan-500 to-indigo-600',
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
  size?: 'sm' | 'md' | 'lg' | 'xl';
  online?: boolean;
}

const SIZE_MAP = {
  sm: 'w-9 h-9 text-xs',
  md: 'w-11 h-11 text-sm',
  lg: 'w-14 h-14 text-base',
  xl: 'w-20 h-20 text-2xl',
};

export const Avatar: React.FC<AvatarProps> = ({
  username,
  displayName,
  avatarUrl,
  size = 'md',
  online,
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
          className="w-full h-full rounded-full object-cover ring-1 ring-white/10"
        />
      ) : (
        <div
          className={`w-full h-full rounded-full bg-gradient-to-br ${pickGradient(
            username
          )} flex items-center justify-center font-semibold text-white select-none shadow-sm`}
        >
          {initials}
        </div>
      )}
      {online !== undefined && (
        <span
          className={`absolute bottom-0 right-0 block rounded-full ring-2 ring-[var(--tg-sidebar)] ${
            size === 'sm' ? 'w-2.5 h-2.5' : 'w-3 h-3'
          } ${online ? 'bg-emerald-400' : 'bg-slate-500/60'}`}
        />
      )}
    </div>
  );
};
