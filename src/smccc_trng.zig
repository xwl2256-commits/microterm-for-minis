// SPDX-License-Identifier: Apache-2.0
// Guest-visible SMCCC TRNG interface backed by a host CSPRNG.
// Not a claim of physical entropy or DEN0098 source certification.
const std = @import("std");
const smccc_version = 0x8000_0000;
const version = 0x8400_0050;
const features = 0x8400_0051;
const uuid = 0x8400_0052;
const rnd32 = 0x8400_0053;
const rnd64 = 0xc400_0053;
const Regs = [4]u64;

fn result(status: i64) Regs {
    return .{ @bitCast(status), 0, 0, 0 };
}

fn supported(id: u32) bool {
    return switch (id) {
        version, features, uuid, rnd32, rnd64 => true,
        else => false,
    };
}

fn host(bytes: []u8) bool {
    return std.os.wasi.random_get(bytes.ptr, bytes.len) == .SUCCESS;
}

fn invoke(id: u32, arg: u64, comptime fill: fn ([]u8) bool) ?Regs {
    const w1: u32 = @truncate(arg);
    switch (id) {
        // PSCI_FEATURES(SMCCC_VERSION). Pass all other PSCI calls through.
        0x8400_000a => return if (w1 == smccc_version) result(0) else null,
        smccc_version => return result(0x10001),
        version => {
            var probe: [1]u8 = undefined;
            defer std.crypto.secureZero(u8, &probe);
            return result(if (fill(&probe)) 0x10000 else -1);
        },
        features => return result(if (supported(w1)) 0 else -1),
        // Stable implementation identifier, not a host or per-user identifier.
        uuid => return .{ 0x6b34ce22, 0x84a1531d, 0x04be4fb6, 0x8cf047da },
        rnd32, rnd64 => {},
        else => return null,
    }
    const width: usize = if (id == rnd32) 32 else 64;
    const request: u64 = if (id == rnd32) w1 else arg;
    if (request == 0 or request > 3 * width) return result(-2);
    const count: usize = @intCast(request);
    var scratch: [24]u8 = undefined;
    defer std.crypto.secureZero(u8, &scratch);
    const bytes = scratch[0 .. (count + 7) / 8];
    if (!fill(bytes)) return result(-3);
    if (count % 8 != 0) bytes[bytes.len - 1] &= @as(u8, 0xff) >> @intCast(8 - count % 8);
    var out = result(0);
    // Low bits in X3/W3 first; high unused bits and registers stay zero.
    for (bytes, 0..) |byte, i| {
        const bit = i * 8;
        out[3 - bit / width] |= @as(u64, byte) << @intCast(bit % width);
    }
    return out;
}

pub fn dispatch(regs: *Regs) bool {
    const out = invoke(@truncate(regs[0]), regs[1], host) orelse return false;
    regs.* = out;
    return true;
}

const expect = std.testing.expect;
const equal = std.testing.expectEqual;
fn ok(bytes: []u8) bool {
    @memset(bytes, 0xff);
    return true;
}
fn fail(bytes: []u8) bool {
    @memset(bytes, 0xff);
    return false;
}

test "discovery, unavailable source and unrelated firmware calls" {
    try expect(invoke(0x8400_0003, 0, ok) == null);
    try expect(invoke(0x8400_000a, 0x8400_0003, ok) == null);
    try equal(result(0), invoke(0x8400_000a, smccc_version, ok).?);
    try equal(result(0x10001), invoke(smccc_version, 0, ok).?);
    try equal(result(0x10000), invoke(version, 0, ok).?);
    try equal(result(-1), invoke(version, 0, fail).?);
    try equal(result(-1), invoke(features, 0x8400_0003, ok).?);
    for ([_]u32{ version, features, uuid, rnd32, rnd64 }) |fid| {
        try equal(result(0), invoke(features, fid, ok).?);
    }
}

test "all widths, boundaries, register placement, failed host" {
    for ([_]u32{ rnd32, rnd64 }) |id| {
        const width: usize = if (id == rnd32) 32 else 64;
        try equal(result(-2), invoke(id, 0, ok).?);
        try equal(result(-2), invoke(id, 3 * width + 1, ok).?);
        try equal(result(-3), invoke(id, width, fail).?);
        for (1..3 * width + 1) |n| {
            const regs = invoke(id, n, ok).?;
            try equal(@as(u64, 0), regs[0]);
            for (0..3) |i| {
                const bits = @min(width, n -| (i * width));
                const mask: u64 = @intCast((@as(u128, 1) << @intCast(bits)) - 1);
                try equal(mask, regs[3 - i]);
            }
        }
    }
    try equal(result(-2), invoke(rnd64, 0x100000001, ok).?);
    try equal(Regs{ 0, 0, 0, 1 }, invoke(rnd32, 0x100000001, ok).?);
}
