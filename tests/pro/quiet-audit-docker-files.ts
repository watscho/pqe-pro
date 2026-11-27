import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { z } from "zod";
import { quietAuditLimits, type QuietAuditFile } from "./quiet-audit-contracts.ts";

const base64 = z.string().max(Math.ceil(quietAuditLimits.configBytes / 3) * 4);
export const quietAuditFileStatSchema = z.strictObject({
  size: z.number().int().nonnegative().max(262144),
  uid: z.number().int().positive().max(2147483647),
  gid: z.number().int().nonnegative().max(2147483647),
  mode: z.number().int().min(0).max(0o777),
  regular: z.boolean(),
  symbolicLink: z.boolean(),
});
const fileReplySchema = z.strictObject({
  stat: quietAuditFileStatSchema,
  base64,
});

export function quietAuditDigest(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function quietAuditDecodeFile(raw: unknown): QuietAuditFile {
  const value = fileReplySchema.parse(raw);
  const bytes = Buffer.from(value.base64, "base64");
  assert.equal(bytes.toString("base64"), value.base64, "QUIET_AUDIT_FILE_ENCODING");
  assert.equal(value.stat.regular, true, "QUIET_AUDIT_FILE_NOT_REGULAR");
  assert.equal(value.stat.symbolicLink, false, "QUIET_AUDIT_FILE_SYMLINK");
  assert.equal(bytes.length, value.stat.size, "QUIET_AUDIT_FILE_SIZE_CHANGED");
  assert.ok(bytes.length <= quietAuditLimits.configBytes, "QUIET_AUDIT_FILE_LIMIT");
  return Object.freeze({
    bytes,
    sha256: quietAuditDigest(bytes),
    uid: value.stat.uid,
    gid: value.stat.gid,
    mode: value.stat.mode,
    size: bytes.length,
  });
}

/** The single owned OFF representation is shared with the independent restoration owner. */
export function quietAuditOffConfig(original: QuietAuditFile, runId: string): QuietAuditFile {
  z.uuid().parse(runId);
  assert.equal(quietAuditDigest(original.bytes), original.sha256, "QUIET_AUDIT_ORIGINAL_HASH");
  assert.equal(original.bytes.length, original.size, "QUIET_AUDIT_ORIGINAL_SIZE");
  const bytes = Buffer.concat([
    original.bytes,
    Buffer.from(`\n# PQE quiet audit ${runId}\nautovacuum = 'off'\n`),
  ]);
  assert.ok(bytes.length <= quietAuditLimits.configBytes, "QUIET_AUDIT_OFF_CONFIG_LIMIT");
  return Object.freeze({ ...original, bytes, size: bytes.length, sha256: quietAuditDigest(bytes) });
}

/**
 * Fixed in-image file port. Native preparation must qualify these core Perl modules; their
 * absence refuses before a configuration change. No interpreter/package installation occurs.
 * Directory handles anchor each component; only the final owned name can be published.
 */
export const quietAuditFileProgram = String.raw`
use strict;
use warnings;
use Fcntl qw(:DEFAULT :mode O_NOFOLLOW O_DIRECTORY);
use IO::Handle;
use JSON::PP;
use MIME::Base64 qw(encode_base64 decode_base64);
use Digest::SHA qw(sha256_hex);

sub fail { die "QUIET_AUDIT_FILE_PORT_REFUSED\n"; }
binmode STDIN;
binmode STDOUT;
my $input = '';
while (1) {
  my $part = '';
  my $count = sysread(STDIN, $part, 8192);
  fail() unless defined $count;
  last if $count == 0;
  $input .= $part;
  fail() if length($input) > 131072;
}
my $request = eval { JSON::PP->new->utf8->decode($input) };
fail() if $@ || ref($request) ne 'HASH';
my $op = $request->{op} // '';
fail() unless $op =~ /\A(?:config|stat|read|publish|elf)\z/;
my @keys = $op eq 'publish'
  ? qw(op base expected allowed sha256 base64 uid gid mode temp)
  : $op eq 'read' ? qw(op base path offset length)
  : $op eq 'stat' ? qw(op base path)
  : $op eq 'config' ? qw(op base) : qw(op);
fail() unless join(',', sort keys %$request) eq join(',', sort @keys);

sub same_file {
  my ($left, $right) = @_;
  for my $index (0, 1, 2, 3, 4, 5, 7, 9, 10) {
    fail() unless $left->[$index] == $right->[$index];
  }
}
sub regular {
  my ($info) = @_;
  fail() unless @$info && S_ISREG($info->[2]) && $info->[3] == 1;
}
sub describe {
  my ($info) = @_;
  return {
    size => 0 + $info->[7], uid => 0 + $info->[4], gid => 0 + $info->[5],
    mode => 0 + ($info->[2] & 07777),
    regular => S_ISREG($info->[2]) ? JSON::PP::true : JSON::PP::false,
    symbolicLink => S_ISLNK($info->[2]) ? JSON::PP::true : JSON::PP::false,
  };
}
sub read_owned {
  my ($name, $limit) = @_;
  my @before = lstat($name);
  regular(\@before);
  fail() unless $before[7] >= 0 && $before[7] <= $limit;
  sysopen(my $file, $name, O_RDONLY | O_NOFOLLOW) or fail();
  binmode $file;
  my @opened = stat($file);
  same_file(\@before, \@opened);
  my $bytes = '';
  while (length($bytes) < $before[7]) {
    my $part = '';
    my $count = sysread($file, $part, $before[7] - length($bytes));
    fail() unless defined($count) && $count > 0;
    $bytes .= $part;
  }
  my @after = stat($file);
  same_file(\@opened, \@after);
  close($file) or fail();
  my @named = lstat($name);
  same_file(\@after, \@named);
  return ($bytes, \@after);
}

my $result;
if ($op eq 'elf') {
  # This one kernel-owned link intentionally follows the actual PID 1 executable.
  sysopen(my $file, '/proc/1/exe', O_RDONLY) or fail();
  my @info = stat($file);
  fail() unless S_ISREG($info[2]) && $info[7] >= 64;
  my $bytes = '';
  my $count = sysread($file, $bytes, 64);
  fail() unless defined($count) && $count == 64;
  close($file) or fail();
  $result = { base64 => encode_base64($bytes, '') };
} else {
  my $base = $request->{base} // '';
  fail() unless $base eq '/var/lib/postgresql/data/pqe-data'
    || $base eq '/var/lib/postgresql/pqe-data';
  sysopen(my $directory, '/', O_RDONLY | O_DIRECTORY | O_NOFOLLOW) or fail();
  chdir($directory) or fail();
  for my $component (grep { length($_) } split('/', $base)) {
    sysopen(my $next, $component, O_RDONLY | O_DIRECTORY | O_NOFOLLOW) or fail();
    chdir($next) or fail();
    close($directory) or fail();
    $directory = $next;
  }
  my $path = $op eq 'config' || $op eq 'publish'
    ? 'postgresql.auto.conf' : ($request->{path} // '');
  fail() unless $path eq 'postgresql.auto.conf' || $path eq 'global/pg_control'
    || $path =~ /\Apg_multixact\/offsets\/[0-9A-F]{4}\z/;
  my @parts = split('/', $path);
  my $name = pop @parts;
  for my $component (@parts) {
    sysopen(my $next, $component, O_RDONLY | O_DIRECTORY | O_NOFOLLOW) or fail();
    chdir($next) or fail();
    close($directory) or fail();
    $directory = $next;
  }
  my $limit = $path eq 'postgresql.auto.conf' ? 65536
    : $path eq 'global/pg_control' ? 8192 : 262144;
  if ($op eq 'stat') {
    my @info = lstat($name);
    fail() unless @info && $info[7] >= 0 && $info[7] <= $limit;
    $result = describe(\@info);
  } elsif ($op eq 'read') {
    my $offset = $request->{offset};
    my $length = $request->{length};
    fail() unless defined($offset) && defined($length)
      && $offset =~ /\A[0-9]+\z/ && $length =~ /\A[0-9]+\z/
      && $offset <= $limit && $length <= 65536;
    my @before = lstat($name);
    regular(\@before);
    fail() unless $before[7] <= $limit && $offset + $length <= $before[7];
    if ($path =~ /\Apg_multixact\//) {
      fail() unless $length == 4 && $offset % 4 == 0
        && $before[7] % 8192 == 0 && $before[7] >= (int($offset / 8192) + 1) * 8192;
    }
    sysopen(my $file, $name, O_RDONLY | O_NOFOLLOW) or fail();
    binmode $file;
    my @opened = stat($file);
    same_file(\@before, \@opened);
    defined(sysseek($file, $offset, 0)) or fail();
    my $bytes = '';
    while (length($bytes) < $length) {
      my $part = '';
      my $count = sysread($file, $part, $length - length($bytes));
      fail() unless defined($count) && $count > 0;
      $bytes .= $part;
    }
    my @after = stat($file);
    same_file(\@opened, \@after);
    close($file) or fail();
    my @named = lstat($name);
    same_file(\@after, \@named);
    $result = { base64 => encode_base64($bytes, '') };
  } else {
    my ($bytes, $info) = read_owned($name, $limit);
    my ($effective_gid) = split(' ', $));
    fail() unless $info->[4] == $> && $info->[5] == $effective_gid && $> > 0;
    if ($op eq 'publish') {
      my $expected = $request->{expected} // '';
      my $new_hash = $request->{sha256} // '';
      my $allowed = $request->{allowed};
      fail() unless ref($allowed) eq 'ARRAY' && @$allowed == 2;
      for my $hash ($expected, $new_hash, @$allowed) {
        fail() unless defined($hash) && $hash =~ /\A[0-9a-f]{64}\z/;
      }
      fail() unless grep { $_ eq $expected } @$allowed;
      fail() unless grep { $_ eq $new_hash } @$allowed;
      fail() unless $info->[4] == $request->{uid} && $info->[5] == $request->{gid}
        && ($info->[2] & 07777) == $request->{mode};
      my $encoded = $request->{base64} // '';
      fail() unless $encoded =~ /\A(?:[A-Za-z0-9+\/]{4})*(?:[A-Za-z0-9+\/]{2}==|[A-Za-z0-9+\/]{3}=)?\z/;
      my $next_bytes = decode_base64($encoded);
      fail() unless length($next_bytes) <= 65536 && sha256_hex($next_bytes) eq $new_hash;
      my $actual = sha256_hex($bytes);
      fail() unless $actual eq $expected || $actual eq $new_hash;
      if ($actual ne $new_hash) {
        my $temp = $request->{temp} // '';
        fail() unless $temp =~ /\A\.postgresql\.auto\.conf\.quiet-[0-9a-f-]{36}-[0-9a-f]{64}\.tmp\z/;
        sysopen(my $file, $temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or fail();
        binmode $file;
        my $written = 0;
        while ($written < length($next_bytes)) {
          my $count = syswrite($file, $next_bytes, length($next_bytes) - $written, $written);
          fail() unless defined($count) && $count > 0;
          $written += $count;
        }
        chown($request->{uid}, $request->{gid}, $file) == 1 or fail();
        chmod($request->{mode}, $file) == 1 or fail();
        $file->sync() or fail();
        close($file) or fail();
        # Custody excludes competing writers; recheck before the atomic publication.
        my ($current, $current_info) = read_owned($name, $limit);
        same_file($info, $current_info);
        fail() unless sha256_hex($current) eq $expected;
        rename($temp, $name) or fail();
        $directory->sync() or fail();
        ($bytes, $info) = read_owned($name, $limit);
        fail() unless sha256_hex($bytes) eq $new_hash;
      }
      # An earlier owner may have died after rename but before directory sync.
      # Idempotent publication still confirms durability without rewriting bytes.
      sysopen(my $confirmed, $name, O_RDONLY | O_NOFOLLOW) or fail();
      $confirmed->sync() or fail();
      close($confirmed) or fail();
      $directory->sync() or fail();
    }
    $result = { stat => describe($info), base64 => encode_base64($bytes, '') };
  }
  close($directory) or fail();
}
my $output = JSON::PP->new->utf8->canonical->encode($result);
fail() if length($output) > 131072;
print STDOUT $output or fail();
`;
