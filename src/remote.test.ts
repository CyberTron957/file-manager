import { describe, it, expect } from 'vitest';
import { crossesPlaces, displayName, hostKeyQuestion, isRemote, remoteCrumbs, remoteSplit, type RemoteConnection } from './remote';
import { archiveSplit } from './utils';

const pi = { id: 'pi', name: 'Raspberry Pi' } as RemoteConnection;

describe('server paths', () => {
  it('tells server paths apart and splits them', () => {
    expect(isRemote('/@remote/pi/home')).toBe(true);
    expect(isRemote('/Users/me')).toBe(false);
    expect(isRemote('/@remotes/x')).toBe(false);
    expect(remoteSplit('/@remote/pi/home/pi')).toEqual({ id: 'pi', inner: '/home/pi' });
    expect(remoteSplit('/@remote/pi')).toEqual({ id: 'pi', inner: '/' });
    expect(remoteSplit('/Users/me')).toBeNull();
  });

  it('shows the server by name at its top folder', () => {
    expect(displayName('/@remote/pi', [pi])).toBe('Raspberry Pi');
    expect(displayName('/@remote/pi/home', [pi])).toBe('home');
    expect(displayName('/Users/me/Documents', [])).toBe('Documents');
    expect(remoteCrumbs('/@remote/pi/home/pi', [pi])).toEqual([
      { label: 'Raspberry Pi', path: '/@remote/pi' },
      { label: 'home', path: '/@remote/pi/home' },
      { label: 'pi', path: '/@remote/pi/home/pi' },
    ]);
    expect(remoteCrumbs('/Users', [pi])).toBeNull();
  });

  it('knows when a copy crosses from this Mac to a server, or between servers', () => {
    expect(crossesPlaces('/Users/me/a.txt', '/@remote/pi/home')).toBe(true);
    expect(crossesPlaces('/@remote/pi/a', '/@remote/nas/b')).toBe(true);
    expect(crossesPlaces('/@remote/pi/a', '/@remote/pi/b')).toBe(false);
    expect(crossesPlaces('/Users/a', '/Volumes/USB')).toBe(false);
  });

  it('reads host key questions out of SFTP errors', () => {
    expect(hostKeyQuestion('unknown-host-key SHA256:abc')).toEqual({ kind: 'unknown', fingerprint: 'SHA256:abc' });
    expect(hostKeyQuestion('changed-host-key SHA256:xyz')).toEqual({ kind: 'changed', fingerprint: 'SHA256:xyz' });
    expect(hostKeyQuestion('The server refused')).toBeNull();
  });

  it("doesn't browse into zips on a server", () => {
    expect(archiveSplit('/@remote/pi/home/a.zip/inner')).toBeNull();
    expect(archiveSplit('/Users/me/a.zip/inner')).toEqual({ archive: '/Users/me/a.zip', inner: 'inner' });
  });
});
