// SPDX-License-Identifier: Apache-2.0
// Offsets within FDT_STRUCT. Only zero placeholders exist in builder buffers.
const std = @import("std");
pub const enabled = @import("builtin").target.os.tag == .wasi;
pub const rng_len = 32;
pub const kaslr_len = 8;
pub const Slots = struct { rng: usize = 0, kaslr: usize = 0 };

fn host(data: []u8) bool {
    return std.os.wasi.random_get(data.ptr, data.len) == .SUCCESS;
}

pub fn inject(blob: []u8, slots: Slots) !void {
    if (blob.len < 40) return error.InvalidFdtHeader;
    const offset = std.mem.readInt(u32, blob[8..12], .big);
    const len = std.mem.readInt(u32, blob[36..40], .big);
    if (offset < 40 or offset > blob.len or len > blob.len - offset) return error.InvalidFdtHeader;
    try fill(blob[offset..][0..len], slots, host);
}

fn field(block: []u8, pos: usize, n: usize) ![]u8 {
    if (pos < 12 or pos > block.len or n > block.len - pos) return error.InvalidSeedOffset;
    if (std.mem.readInt(u32, block[pos - 12 ..][0..4], .big) != 3 or
        std.mem.readInt(u32, block[pos - 8 ..][0..4], .big) != n) return error.InvalidSeedProperty;
    return block[pos..][0..n];
}

fn fill(block: []u8, slots: Slots, comptime source: fn ([]u8) bool) !void {
    const rng = try field(block, slots.rng, rng_len);
    const kaslr = try field(block, slots.kaslr, kaslr_len);
    if (slots.kaslr < slots.rng + rng_len + 12) return error.InvalidSeedOffset;
    errdefer std.crypto.secureZero(u8, rng);
    errdefer std.crypto.secureZero(u8, kaslr);
    // Independent draws. An 8-byte uniform string already encodes a uniform BE64.
    if (!source(rng) or !source(kaslr)) return error.BootRandomUnavailable;
    if (std.mem.allEqual(u8, rng, 0) or std.mem.allEqual(u8, kaslr, 0)) return error.InvalidBootSeed;
}

test "two separate draws, reject malformed slots, scrub partial fills" {
    const fake = struct {
        fn good(data: []u8) bool {
            @memset(data, @intCast(data.len));
            return true;
        }
        fn failed(data: []u8) bool {
            @memset(data, 1);
            return data.len == rng_len;
        }
        fn zero(data: []u8) bool {
            @memset(data, 0);
            return true;
        }
    };
    var block: [64]u8 = @splat(0);
    const slots: Slots = .{ .rng = 12, .kaslr = 56 };
    block[3] = 3;
    block[7] = rng_len;
    block[47] = 3;
    block[51] = kaslr_len;
    const empty = block;
    try fill(&block, slots, fake.good);
    try std.testing.expect(std.mem.allEqual(u8, block[12..44], 32));
    try std.testing.expect(std.mem.allEqual(u8, block[56..64], 8));
    try std.testing.expectError(error.BootRandomUnavailable, fill(&block, slots, fake.failed));
    try std.testing.expectEqual(empty, block);
    try std.testing.expectError(error.InvalidBootSeed, fill(&block, slots, fake.zero));
    try std.testing.expectError(error.InvalidSeedOffset, fill(&block, .{}, fake.good));
    try std.testing.expectError(error.InvalidSeedProperty, fill(&block, .{ .rng = 16, .kaslr = 56 }, fake.good));
}
