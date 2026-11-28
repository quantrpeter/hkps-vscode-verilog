module blocking_mix (
  input  wire clk,
  input  wire d,
  output reg  q,
  output reg  q2
);
  always @(posedge clk) begin
    q = d;
    q2 <= q;
  end
endmodule
