import React from 'react';
import type { SubToolId } from '../types/melodyne';

interface IconProps {
  className?: string;
}

export const MainToolIcon: React.FC<IconProps> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
    <path
      d="M4.5 3L15.5 10.2L10.3 11.1L7.8 16.5L4.5 3Z"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinejoin="round"
    />
  </svg>
);

export const PitchToolIcon: React.FC<IconProps> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
    <ellipse cx="10" cy="10" rx="6.5" ry="3" stroke="currentColor" strokeWidth="1.5" />
    <path d="M10 2.5V5.5M10 14.5V17.5M8 4.2L10 2.2L12 4.2M8 15.8L10 17.8L12 15.8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export const PitchModIcon: React.FC<IconProps> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
    <path
      d="M2.5 10C4.2 5 5.8 5 7.5 10C9.2 15 10.8 15 12.5 10C14.2 5 15.8 5 17.5 10"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
    />
  </svg>
);

export const PitchDriftIcon: React.FC<IconProps> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
    <path d="M3 14.5C7 14 13 6 17 5.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    <path d="M3 10H17" stroke="currentColor" strokeWidth="1.1" strokeDasharray="2 2" opacity="0.65" />
  </svg>
);

export const FormantToolIcon: React.FC<IconProps> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
    <path d="M3 13.5C5.2 13.5 6 6.5 8 6.5C10 6.5 10.6 11.5 12.2 11.5C13.8 11.5 14.4 8 15.8 8C16.7 8 17.2 11.5 17.5 13.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    <path d="M4.5 16H15.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
  </svg>
);

export const AmplitudeToolIcon: React.FC<IconProps> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
    <path d="M3 10C5.5 4.2 14.5 4.2 17 10C14.5 15.8 5.5 15.8 3 10Z" stroke="currentColor" strokeWidth="1.5" />
    <path d="M10 3V17" stroke="currentColor" strokeWidth="1.2" opacity="0.7" />
  </svg>
);

export const SibilanceToolIcon: React.FC<IconProps> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
    <rect x="3" y="6" width="14" height="8" rx="4" stroke="currentColor" strokeWidth="1.5" />
    <path d="M6.5 13.5L10.5 6.5M9.5 13.5L13.5 6.5M12.5 13.2L15.2 8.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
  </svg>
);

export const FadeToolIcon: React.FC<IconProps> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
    <path d="M3 14.5L16.5 5.5V14.5H3Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
  </svg>
);

export const TimeToolIcon: React.FC<IconProps> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
    <rect x="6" y="7" width="8" height="6" rx="2.8" stroke="currentColor" strokeWidth="1.5" />
    <path d="M2 10H5.5M14.5 10H18M3.6 8.2L1.8 10L3.6 11.8M16.4 8.2L18.2 10L16.4 11.8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export const AttackToolIcon: React.FC<IconProps> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
    <path d="M3 14.5L7.5 4.5L12 10.5L17 12.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    <circle cx="7.5" cy="4.5" r="1.4" fill="currentColor" />
  </svg>
);

export const SeparationToolIcon: React.FC<IconProps> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
    <path d="M10 3V17" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeDasharray="2 1.8" />
    <path d="M2.5 10C2.5 7.8 4.2 6.5 7.5 6.5V13.5C4.2 13.5 2.5 12.2 2.5 10Z" stroke="currentColor" strokeWidth="1.4" />
    <path d="M17.5 10C17.5 7.8 15.8 6.5 12.5 6.5V13.5C15.8 13.5 17.5 12.2 17.5 10Z" stroke="currentColor" strokeWidth="1.4" />
  </svg>
);

export const SeparationTypeIcon: React.FC<IconProps> = ({ className = 'w-4 h-4' }) => (
  <svg viewBox="0 0 20 20" fill="none" className={className} aria-hidden="true">
    <path d="M3 13C6.5 13 7 7 10 7C13 7 13.5 13 17 13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    <circle cx="10" cy="7" r="1.7" fill="currentColor" />
  </svg>
);

export function renderSubToolIcon(id: SubToolId, className = 'w-4 h-4'): React.ReactNode {
  switch (id) {
    case 'main':
      return <MainToolIcon className={className} />;
    case 'pitch':
      return <PitchToolIcon className={className} />;
    case 'pitch-modulation':
      return <PitchModIcon className={className} />;
    case 'pitch-drift':
      return <PitchDriftIcon className={className} />;
    case 'formant':
      return <FormantToolIcon className={className} />;
    case 'amplitude':
      return <AmplitudeToolIcon className={className} />;
    case 'sibilance':
      return <SibilanceToolIcon className={className} />;
    case 'fade':
      return <FadeToolIcon className={className} />;
    case 'time':
      return <TimeToolIcon className={className} />;
    case 'attack-speed':
      return <AttackToolIcon className={className} />;
    case 'separation':
      return <SeparationToolIcon className={className} />;
    case 'separation-type':
      return <SeparationTypeIcon className={className} />;
  }
}
