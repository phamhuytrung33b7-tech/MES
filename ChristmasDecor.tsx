import React from 'react';

interface SnowflakeSpec {
  left: string;
  size: number;
  duration: string;
  delay: string;
  drift: string;
  opacity: number;
  char: '❄' | '•' | '✦';
}

const SNOWFLAKES: SnowflakeSpec[] = [
  { left: '3%', size: 12, duration: '13s', delay: '-2s', drift: '18px', opacity: 0.65, char: '❄' },
  { left: '9%', size: 7, duration: '10s', delay: '-7s', drift: '-14px', opacity: 0.55, char: '•' },
  { left: '15%', size: 14, duration: '16s', delay: '-4s', drift: '24px', opacity: 0.5, char: '❄' },
  { left: '22%', size: 6, duration: '11s', delay: '-9s', drift: '-18px', opacity: 0.6, char: '•' },
  { left: '29%', size: 11, duration: '14s', delay: '-1s', drift: '16px', opacity: 0.55, char: '✦' },
  { left: '36%', size: 15, duration: '18s', delay: '-11s', drift: '-22px', opacity: 0.45, char: '❄' },
  { left: '43%', size: 7, duration: '12s', delay: '-5s', drift: '12px', opacity: 0.6, char: '•' },
  { left: '50%', size: 13, duration: '15s', delay: '-8s', drift: '-20px', opacity: 0.5, char: '❄' },
  { left: '57%', size: 6, duration: '10.5s', delay: '-3s', drift: '15px', opacity: 0.55, char: '•' },
  { left: '64%', size: 12, duration: '17s', delay: '-13s', drift: '-16px', opacity: 0.5, char: '❄' },
  { left: '71%', size: 9, duration: '12.5s', delay: '-6s', drift: '14px', opacity: 0.45, char: '✦' },
  { left: '78%', size: 14, duration: '15.5s', delay: '-10s', drift: '-24px', opacity: 0.5, char: '❄' },
  { left: '84%', size: 6, duration: '11.5s', delay: '-4.5s', drift: '12px', opacity: 0.6, char: '•' },
  { left: '90%', size: 13, duration: '14.5s', delay: '-12s', drift: '-18px', opacity: 0.55, char: '❄' },
  { left: '96%', size: 8, duration: '13.5s', delay: '-7.5s', drift: '-12px', opacity: 0.5, char: '•' },
];

export function ChristmasSnowfall({ enabled = true }: { enabled?: boolean }) {
  if (!enabled) return null;
  return (
    <div
      aria-hidden="true"
      className="fixed inset-0 pointer-events-none z-30 overflow-hidden print:hidden xmas-snow-container"
    >
      {SNOWFLAKES.map((flake, idx) => (
        <span
          key={idx}
          className="xmas-snowflake select-none"
          style={{
            left: flake.left,
            fontSize: `${flake.size}px`,
            animationDuration: flake.duration,
            animationDelay: flake.delay,
            opacity: flake.opacity,
            '--xmas-drift': flake.drift,
          }}
        >
          {flake.char}
        </span>
      ))}
    </div>
  );
}

const LIGHT_COLORS = ['#DC2626', '#F59E0B', '#16A34A', '#FEF08A', '#EF4444', '#38BDF8'];

export function ChristmasLightsGarland() {
  const count = 28;
  return (
    <div
      aria-hidden="true"
      className="relative w-full h-3.5 overflow-hidden pointer-events-none select-none print:hidden bg-gradient-to-b from-[#0F3D27]/8 to-transparent"
    >
      {/* Dây đèn uốn nhẹ */}
      <svg
        className="absolute inset-x-0 top-0 w-full h-2"
        viewBox="0 0 1200 12"
        preserveAspectRatio="none"
      >
        <path
          d="M0 1 Q75 11 150 1 T300 1 T450 1 T600 1 T750 1 T900 1 T1050 1 T1200 1"
          fill="none"
          stroke="#14532D"
          strokeWidth="1.4"
          strokeOpacity="0.65"
        />
      </svg>
      <div className="absolute inset-x-0 top-0 flex items-start justify-around px-2">
        {Array.from({ length: count }).map((_, i) => {
          const color = LIGHT_COLORS[i % LIGHT_COLORS.length];
          const delay = `${(i % 6) * 0.45}s`;
          const dropClass = i % 2 === 0 ? 'mt-1' : 'mt-1.5';
          return (
            <span
              key={i}
              className={`xmas-bulb ${dropClass}`}
              style={{
                backgroundColor: color,
                boxShadow: `0 0 6px 1px ${color}`,
                animationDelay: delay,
              }}
            />
          );
        })}
      </div>
    </div>
  );
}

export function ChristmasHollyIcon({ className = 'w-6 h-6' }: { className?: string }) {
  return (
    <svg viewBox="0 0 36 36" fill="none" className={className} aria-hidden="true">
      <path
        d="M17.5 18C12 16.5 7 19.5 4.5 23.5C8.5 25 13 24.5 17 20.5"
        fill="#166534"
      />
      <path
        d="M18.5 18C24 16.5 29 19.5 31.5 23.5C27.5 25 23 24.5 19 20.5"
        fill="#15803D"
      />
      <path
        d="M18 17C16 12 18 7 18 4.5C20 7.5 21 12 19.5 17"
        fill="#14532D"
      />
      <circle cx="15" cy="19.5" r="3" fill="#DC2626" />
      <circle cx="21" cy="19.5" r="3" fill="#B91C1C" />
      <circle cx="18" cy="16.5" r="3.2" fill="#EF4444" />
      <circle cx="17" cy="15.5" r="0.9" fill="#FEE2E2" />
    </svg>
  );
}

export function ChristmasTreeSVG({ className = 'w-12 h-12' }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 72" fill="none" className={className} aria-hidden="true">
      {/* Star topper */}
      <path
        d="M32 3L34.7 9.6L41.8 10.2L36.4 14.9L38 21.8L32 18.1L26 21.8L27.6 14.9L22.2 10.2L29.3 9.6L32 3Z"
        fill="#FBBF24"
        stroke="#FEF08A"
        strokeWidth="0.8"
      />
      {/* Trunk */}
      <rect x="27" y="57" width="10" height="11" rx="2" fill="#78350F" />
      {/* Bottom tier */}
      <path d="M8 58L32 30L56 58H8Z" fill="#14532D" />
      {/* Middle tier */}
      <path d="M13 44L32 21L51 44H13Z" fill="#15803D" />
      {/* Top tier */}
      <path d="M19 31L32 14L45 31H19Z" fill="#16A34A" />
      {/* Subtle garland ribbons */}
      <path d="M21 29Q32 34 43 29" stroke="#FDE047" strokeWidth="1.5" strokeLinecap="round" strokeOpacity="0.85" />
      <path d="M15 43Q32 49 49 43" stroke="#FDE047" strokeWidth="1.6" strokeLinecap="round" strokeOpacity="0.8" />
      <path d="M11 56Q32 61 53 56" stroke="#FCA5A5" strokeWidth="1.6" strokeLinecap="round" strokeOpacity="0.75" />
      {/* Ornaments */}
      <circle cx="26" cy="26" r="2.2" fill="#EF4444" />
      <circle cx="38" cy="27" r="2" fill="#FDE047" />
      <circle cx="22" cy="39" r="2.5" fill="#F59E0B" />
      <circle cx="33" cy="36" r="2.6" fill="#EF4444" />
      <circle cx="43" cy="40" r="2.3" fill="#E0F2FE" />
      <circle cx="19" cy="52" r="2.8" fill="#EF4444" />
      <circle cx="31" cy="51" r="2.6" fill="#FBBF24" />
      <circle cx="44" cy="53" r="2.7" fill="#DC2626" />
      {/* Snow base */}
      <ellipse cx="32" cy="68" rx="20" ry="3" fill="#F0FDF4" fillOpacity="0.8" />
    </svg>
  );
}

export function ChristmasGiftSVG({ className = 'w-10 h-10' }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" fill="none" className={className} aria-hidden="true">
      <rect x="8" y="20" width="32" height="22" rx="3" fill="#B91C1C" />
      <rect x="5" y="14" width="38" height="8" rx="2.5" fill="#DC2626" />
      <rect x="21" y="14" width="6" height="28" fill="#FBBF24" />
      <rect x="8" y="28" width="32" height="4.5" fill="#FBBF24" />
      <path d="M24 14C20 8 12 7 12 11.5C12 14.5 18 14.5 24 14Z" fill="#FDE047" />
      <path d="M24 14C28 8 36 7 36 11.5C36 14.5 30 14.5 24 14Z" fill="#FBBF24" />
      <circle cx="24" cy="14" r="2.6" fill="#F59E0B" />
    </svg>
  );
}

export function ChristmasDashboardBanner({
  snowEnabled,
  onToggleSnow,
}: {
  snowEnabled: boolean;
  onToggleSnow: () => void;
}) {
  return (
    <div className="relative overflow-hidden rounded-2xl bg-gradient-to-r from-[#0B3521] via-[#14532D] to-[#7F1D1D] text-white border border-amber-300/35 shadow-lg print:hidden">
      {/* Subtle decorative radial lights */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -top-16 -right-12 w-56 h-56 rounded-full bg-amber-300/20 blur-3xl"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-16 left-20 w-48 h-48 rounded-full bg-emerald-300/15 blur-3xl"
      />

      {/* Tiny static snow stars */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 opacity-45">
        <span className="absolute top-3 left-[18%] text-amber-200 text-xs">✦</span>
        <span className="absolute top-4 left-[48%] text-white/80 text-[10px]">❄</span>
        <span className="absolute bottom-3 left-[32%] text-amber-200/80 text-[10px]">•</span>
        <span className="absolute top-3 right-[22%] text-amber-100 text-xs">✦</span>
        <span className="absolute bottom-4 right-[14%] text-white/70 text-xs">❄</span>
      </div>

      <div className="relative px-4 sm:px-7 py-3.5 sm:py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3 sm:gap-4 min-w-0">
          <div className="shrink-0 bg-white/10 rounded-xl p-1.5 ring-1 ring-amber-200/30">
            <ChristmasTreeSVG className="w-10 h-11 sm:w-12 sm:h-13" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <h2 className="text-lg sm:text-2xl font-black tracking-tight text-amber-200 leading-tight">
                Merry Christmas 2026
              </h2>
              <span className="text-white/50 hidden sm:inline" aria-hidden="true">·</span>
              <span className="text-xs sm:text-sm font-bold text-emerald-100">
                Giáng Sinh An Lành
              </span>
            </div>
            <p className="text-xs sm:text-sm text-emerald-50/90 mt-0.5 leading-snug">
              Chúc toàn thể anh chị em xưởng sản xuất mùa Noel ấm áp, mạnh khỏe và hoàn thành xuất sắc kế hoạch sản xuất!
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5 shrink-0 self-end sm:self-center">
          <ChristmasGiftSVG className="w-8 h-8 hidden md:block shrink-0" />
          <button
            type="button"
            onClick={onToggleSnow}
            title={snowEnabled ? 'Tạm tắt hiệu ứng tuyết rơi' : 'Bật hiệu ứng tuyết rơi'}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-white/12 hover:bg-white/20 text-amber-100 border border-amber-200/35 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <span aria-hidden="true">❄</span>
            <span>{snowEnabled ? 'Tắt tuyết' : 'Bật tuyết'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
