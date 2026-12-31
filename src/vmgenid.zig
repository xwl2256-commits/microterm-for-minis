// SPDX-License-Identifier: Apache-2.0
// A generation ID is public uniqueness data, not a credited entropy seed.
const std = @import("std");
pub const enabled = @import("builtin").target.os.tag == .wasi;
pub const offset = 0xf000; // Final page of low RAM, outside Linux System RAM.
pub const spi = 15; // Immediately below the first virtio SPI (16).
pub const intid = 32 + spi;
const Id = [16]u8;

extern "tinyarm_host" fn vmgenid_irq(active: u32) void;

pub inline fn irq(id: u32, active: bool) void {
    if (enabled and id == intid) vmgenid_irq(@intFromBool(active));
}

fn host(buf: *Id) bool {
    return std.os.wasi.random_get(buf, buf.len) == .SUCCESS;
}

fn rotate(low: []u8, comptime fill: fn (*Id) bool) !void {
    if (low.len != offset + 4096) return error.BadVmgenidRegion;
    const prev = low[offset..][0..16];
    var id: Id = undefined;
    defer std.crypto.secureZero(u8, &id);
    if (!fill(&id)) return error.VmgenidSourceFailed;
    if (std.mem.eql(u8, &id, prev) or std.mem.allEqual(u8, &id, 0) or std.mem.allEqual(u8, &id, 255))
        return error.BadVmgenid;
    @memcpy(prev, &id);
}

pub fn init(low: []u8) !void {
    try rotate(low, host);
}

// Only after both RAM and GIC state are restored, before starting any vCPU.
pub fn restore(low: []u8, bus: anytype, dist: u64) !void {
    try init(low);
    const mask = @as(u32, 1) << (intid % 32);
    const word = 4 * (intid / 32);
    // Never resume into an absent driver or an in-flight old interrupt.
    const enabled_irqs = bus.read(dist + 0x100 + word, .u32) orelse return error.BadVmgenidGic;
    const active = bus.read(dist + 0x300 + word, .u32) orelse return error.BadVmgenidGic;
    if (enabled_irqs & mask == 0 or active & mask != 0) return error.VmgenidUnavailable;
    _ = bus.write(dist + 0x200 + word, mask, .u32) orelse return error.BadVmgenidGic;
}

test "fresh IDs only; a failure leaves the previous generation intact" {
    const source = struct {
        fn good(bytes: *Id) bool {
            @memset(bytes, 42);
            return true;
        }
        fn bad(bytes: *Id) bool {
            @memset(bytes, 0);
            return false;
        }
        fn zeros(bytes: *Id) bool {
            @memset(bytes, 0);
            return true;
        }
    };
    var ram: [65536]u8 = @splat(0);
    try std.testing.expectError(error.BadVmgenidRegion, rotate(ram[0..16], source.good));
    try rotate(&ram, source.good);
    try std.testing.expectError(error.BadVmgenid, rotate(&ram, source.good));
    try std.testing.expectError(error.BadVmgenid, rotate(&ram, source.zeros));
    try std.testing.expectError(error.VmgenidSourceFailed, rotate(&ram, source.bad));
    try std.testing.expect(std.mem.allEqual(u8, ram[offset..][0..16], 42));
    try std.testing.expect(ram[offset - 1] == 0 and ram[offset + 16] == 0);
}
